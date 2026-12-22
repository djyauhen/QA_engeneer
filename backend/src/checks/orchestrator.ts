import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AiCallError, AiClient, completeFindings } from '../ai/ai.client';
import { GROK_PROBE, GrokProbe, nanoGptProfile } from '../ai/ai-profile';
import { GrokBuildAiClient } from '../ai/grok.client';
import { NanoGptAiClient } from '../ai/nanogpt.client';
import { QwenAiClient } from '../ai/qwen.client';
import { AiMaterials, buildAiMaterials, outletFromCardName, pageTextForAi, readLandingIndexHtml } from '../ai/materials';
import { factSearchForCheck, loadFactSheet } from '../ai/facts';
import { capturePreviewPage, captureQaSurfaces, OutletReferenceShots } from '../ai/outlet-capture';
import { matchNamedOutlet } from '../ai/outlets';
import { QA_INSTRUCTION } from '../ai/qa-instruction';
import { AioClient, AioDownloadError, LanderArchives, OriginalFile } from '../aio/aio.client';
import { htmlZip, materializeServedPage, packLanding, textPage } from '../keitaro/assemble';
import { isZip, KeitaroClient, KeitaroError } from '../keitaro/keitaro.client';
import { CheckStatsService, CostsService, RulesService } from '../admin/admin.services';
import { AppConfig, previewLinkConfigured } from '../config';
import { unpackZip, UNPACK_TOO_LARGE } from '../files/unpack';
import { WorkdirService } from '../files/workdir.service';
import { LighthouseRunner } from '../lighthouse/lighthouse';
import { cloneRules, effectiveLanguages, expectFormMacroForLander } from '../rules/rules';
import { sanitizeReport } from '../redact';
import { AiBlock, ReportPayload, StaticItem } from '../reports/report.types';
import { APP_CONFIG, CHECK_ARCHIVES_REPO, REPORTS_REPO } from '../tokens';
import {
  AI_STATUS_ERROR,
  AI_STATUS_READY,
  AI_STATUS_SKIPPED,
  AI_STATUS_WAITING,
  LH_STATUS_DONE,
  LH_STATUS_ERROR,
  LH_STATUS_SKIPPED,
  STATIC_SUMMARY_INCOMPLETE,
} from '../tokens';
import { CheckArchivesRepo, ReportsRepo } from '../storage/repos';
import {
  StaticChecks,
  STATIC_CHECK_NAMES,
  MERGED_SPLIT_UNAVAILABLE,
  MERGED_SPLIT_UNPACK_FAILED,
  checkRequiredSplits,
  failedSplitCheck,
  runStaticChecks,
  summarizeStatic,
} from '../static/static-checks';
import { isLandingResolveError } from '../static/landing-utils';
import { captureStandJpeg, wantsVisualCapture } from '../stand/capture';
import { resolveChromeExecutable } from '../stand/chrome-path';
import { resolveStandFormHtml } from '../stand/form-html';
import { PreviewService } from '../stand/preview.service';
import { abortError, CheckRecord, isAbort } from './check.record';
import { ATTEMPTS, HaltAttempts, withAttempts } from './retry';

@Injectable()
export class CheckOrchestrator {
  private readonly logger = new Logger(CheckOrchestrator.name);

  constructor(
    @Inject(AioClient) private readonly aio: AioClient,
    @Inject(KeitaroClient) private readonly keitaro: KeitaroClient,
    @Inject(StaticChecks) private readonly staticChecks: StaticChecks,
    @Inject(AiClient) private readonly ai: AiClient,
    @Inject(LighthouseRunner) private readonly lighthouse: LighthouseRunner,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly rules: RulesService,
    private readonly costs: CostsService,
    private readonly checkStats: CheckStatsService,
    private readonly workdir: WorkdirService,
    private readonly preview: PreviewService,
    @Inject(REPORTS_REPO) private readonly reports: ReportsRepo,
    @Inject(CHECK_ARCHIVES_REPO) private readonly archives: CheckArchivesRepo,
    @Inject(GROK_PROBE) private readonly grokProbe: GrokProbe,
  ) {}

  async run(check: CheckRecord): Promise<void> {
    if (check.detached || (check.aborted && check.resumeArmed)) return;
    if (check.running) {
      check.rerun = true;
      return;
    }
    check.running = true;
    try {
      await this.execute(check);
    } catch (error) {
      if (!check.reportSaved && !check.detached) {
        this.skipPending(check);
        try {
          await this.saveReport(check);
        } catch (second) {
          if (!isAbort(error)) {
            const detail = second instanceof Error ? second.message : 'save failed';
            this.logger.error(`report save failed: ${detail}`);
            check.step('report', 'failed', 'Не удалось записать отчёт');
          }
        }
      }
    } finally {
      check.running = false;
      if (check.rerun && !check.detached) {
        check.rerun = false;
        await this.run(check);
      }
    }
  }

  private async execute(check: CheckRecord): Promise<void> {
    if (check.detached || check.reportSaved) return;
    this.throwIfAborted(check);
    if (this.failedStep(check)) {
      await this.saveReport(check);
      return;
    }
    if (this.needs(check, 'download_file')) await this.download(check);
    this.throwIfAborted(check);
    if (check.state('download_file') === 'done') await this.ensureFiles(check);
    this.throwIfAborted(check);
    if (this.needs(check, 'static')) await this.staticPhase(check);
    this.throwIfAborted(check);
    if (this.failedStep(check)) {
      await this.saveReport(check);
      return;
    }
    if (check.state('ai_gate') === 'pending') {
      const failed = blocksStaticGate(check.staticBlock?.items ?? []);
      if (failed) {
        check.aiBlock = { status: AI_STATUS_WAITING, findings: [], decision: null, mode: 'real' };
        check.step('ai_gate', 'waiting_user');
      } else {
        check.step('ai_gate', 'done');
      }
    }
    if (check.state('ai_gate') === 'waiting_user') {
      const decision = check.takeQueuedDecision();
      if (!decision) {
        check.resumeArmed = true;
        return;
      }
      check.resumeArmed = false;
      if (check.aiBlock) check.aiBlock.decision = decision;
      check.step('ai_gate', 'done');
      if (decision === 'deny') {
        check.step('stand', 'skipped');
        check.step('ai', 'skipped');
        check.step('lighthouse', 'skipped');
        await this.saveReport(check);
        return;
      }
    }
    let standOk = check.standReady;
    if (this.needs(check, 'stand')) standOk = await this.raiseStand(check);
    this.throwIfAborted(check);
    const screenshot = await this.captureVisual(check, standOk);
    if (standOk) {
      await Promise.all([this.runAi(check, screenshot), this.runLighthouse(check)]);
    } else if (this.needs(check, 'lighthouse') || check.state('lighthouse') === 'pending') {
      check.step('lighthouse', 'skipped', 'Стенд не поднят, прогон Lighthouse невозможен');
      await this.runAi(check, null);
    } else if (this.needs(check, 'ai')) {
      await this.runAi(check, null);
    }
    if (!check.reportSaved) await this.saveReport(check);
  }

  private needs(check: CheckRecord, name: Parameters<CheckRecord['state']>[0]): boolean {
    const state = check.state(name);
    return state === 'pending' || state === 'running' || state === 'retrying';
  }

  private failedStep(check: CheckRecord): boolean {
    return check.steps.some((step) => step.state === 'failed');
  }

  private async download(check: CheckRecord): Promise<void> {
    if (check.keitaro) {
      await this.downloadKeitaro(check);
      return;
    }
    try {
      await withAttempts(ATTEMPTS, async (attempt) => {
        check.step('download_request', attempt === 1 ? 'running' : 'retrying');
        await this.aio.requestDownload(check.card.uuid);
      });
      check.step('download_request', 'done');
    } catch (error) {
      const detail = aioFailureDetail(error);
      check.step(
        'download_request',
        'failed',
        detail ? `Сбой запроса на скачивание после повторов: ${detail}` : 'Сбой запроса на скачивание после повторов',
      );
      throw new Error('download-request-failed');
    }
    let loaded: LanderArchives;
    try {
      loaded = await withAttempts(ATTEMPTS, async (attempt) => {
        check.step('notifications', attempt === 1 ? 'running' : 'retrying');
        return this.aio.findLanderArchives(check.card.uuid);
      });
      check.step('notifications', 'done');
    } catch {
      check.step('notifications', 'failed', 'Сбой опроса уведомлений после повторов');
      throw new Error('notifications-failed');
    }
    try {
      await withAttempts(ATTEMPTS, async (attempt) => {
        check.step('download_file', attempt === 1 ? 'running' : 'retrying');
        try {
          if (check.aborted) throw new HaltAttempts(abortError());
          check.zip = await loaded.original.read(check.signal);
          await this.archives.put(check.id, check.zip);
        } catch (error) {
          if (check.aborted || isAbort(error)) throw new HaltAttempts(abortError());
          if (error instanceof AioDownloadError && error.permanent) throw new HaltAttempts(error);
          throw error;
        }
      });
      check.step('download_file', 'done');
    } catch (error) {
      check.step('download_file', 'failed', downloadFailureText(error));
      throw new Error('download-file-failed');
    }
    await this.readMerged(check, loaded.merged);
  }

  private async downloadKeitaro(check: CheckRecord): Promise<void> {
    const meta = check.keitaro;
    if (!meta) throw new Error('keitaro-missing');
    check.step('download_request', 'skipped');
    check.step('notifications', 'skipped');
    try {
      await withAttempts(ATTEMPTS, async (attempt) => {
        check.step('download_file', attempt === 1 ? 'running' : 'retrying');
        if (check.aborted) throw new HaltAttempts(abortError());
        try {
          check.zip = await this.keitaroArchive(meta, check.signal);
          await this.archives.put(check.id, check.zip);
        } catch (error) {
          if (check.aborted || isAbort(error)) throw new HaltAttempts(abortError());
          if (error instanceof KeitaroError && error.permanent) throw new HaltAttempts(error);
          if (
            error instanceof Error &&
            (error.message === 'У записи Кейтаро нет страницы для проверки' ||
              error.message === 'Кейтаро не отдал архив страницы')
          ) {
            throw new HaltAttempts(error);
          }
          throw error;
        }
      });
      check.step('download_file', 'done');
    } catch (error) {
      const text = error instanceof Error ? error.message : 'Сбой скачивания Кейтаро после повторов';
      check.step('download_file', 'failed', text);
      throw new Error('download-file-failed');
    }
  }

  private async keitaroArchive(
    meta: NonNullable<CheckRecord['keitaro']>,
    signal: AbortSignal,
  ): Promise<Buffer> {
    if (meta.action_type === 'status404' || meta.action_type === 'curl') {
      throw new Error('У записи Кейтаро нет страницы для проверки');
    }
    if (meta.action_type === 'show_html' || meta.action_type === 'show_text') {
      return htmlZip(textPage(meta.action_type, meta.action_payload));
    }
    try {
      const body = await this.keitaro.download(meta.kind, meta.id, signal);
      if (isZip(body)) return body;
    } catch (error) {
      if (!(error instanceof KeitaroError) || !error.permanent) throw error;
    }
    const pageUrl = publicOfferUrl(meta.action_payload);
    if (pageUrl) return htmlZip(await this.keitaro.fetchPage(pageUrl, signal));
    throw new Error('Кейтаро не отдал архив страницы');
  }

  private async readMerged(check: CheckRecord, file: OriginalFile | null): Promise<void> {
    if (!file) return;
    try {
      check.mergedZip = await withAttempts(ATTEMPTS, async () => {
        if (check.aborted) throw new HaltAttempts(abortError());
        try {
          return await file.read(check.signal);
        } catch (error) {
          if (check.aborted || isAbort(error)) throw new HaltAttempts(abortError());
          if (error instanceof AioDownloadError && error.permanent) throw new HaltAttempts(error);
          throw error;
        }
      });
    } catch (error) {
      if (isAbort(error) || check.aborted) throw error instanceof Error ? error : abortError();
      check.mergedZip = null;
      this.logger.error(`merged download failed: ${downloadFailureText(error)}`);
    }
  }

  private async requiredSplits(check: CheckRecord): Promise<StaticItem> {
    const zip = check.mergedZip;
    check.mergedZip = null;
    if (!zip) return checkRequiredSplits(null);
    const dir = path.join(this.workdir.directory(check.id), 'merged');
    try {
      const unpacked = unpackZip(zip, dir);
      return await checkRequiredSplits(unpacked.projectPath);
    } catch {
      return failedSplitCheck(MERGED_SPLIT_UNPACK_FAILED);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private async unpack(check: CheckRecord): Promise<void> {
    try {
      await withAttempts(ATTEMPTS, async (attempt) => {
        check.step('unpack', attempt === 1 ? 'running' : 'retrying');
        if (!check.zip) check.zip = await this.archives.get(check.id);
        if (!check.zip) throw new HaltAttempts(new Error('no-zip'));
        try {
          const unpacked = unpackZip(check.zip, this.workdir.directory(check.id));
          check.projectPath = unpacked.projectPath;
          check.landingFolder = unpacked.landingFolder;
        } catch (error) {
          if (permanentUnpackError(error)) throw new HaltAttempts(error);
          throw error;
        }
      });
      check.zip = null;
      check.step('unpack', 'done');
    } catch (error) {
      check.zip = null;
      check.step('unpack', 'failed', unpackFailureText(error));
      throw new Error('unpack-failed');
    }
  }

  private async staticPhase(check: CheckRecord): Promise<void> {
    const stored = await this.rules.current();
    const rules = cloneRules(stored);
    rules.expectFormMacro = expectFormMacroForLander(check.card.lander_type_name, stored.expectFormMacro);
    try {
      const items = await withAttempts(ATTEMPTS, async (attempt) => {
        check.step('static', attempt === 1 ? 'running' : 'retrying');
        if (!check.projectPath) throw new Error('no-project');
        if (check.keitaro) {
          return runStaticChecks(check.projectPath, rules, {
            profile: 'keitaro',
            requireOfferLink: check.keitaro.kind === 'landing',
          });
        }
        return this.staticChecks.run(check.projectPath, rules);
      });
      const split = check.keitaro ? null : await this.requiredSplits(check);
      const all = split ? [...items, split] : items;
      check.staticBlock = { summary: summarizeStatic(all), items: all };
      check.step('static', 'done');
    } catch {
      check.staticBlock = { summary: STATIC_SUMMARY_INCOMPLETE, items: check.staticBlock?.items ?? [] };
      check.step('static', 'failed', 'Ошибка статики после повторов');
      throw new Error('static-failed');
    }
  }

  private async ensureFiles(check: CheckRecord): Promise<void> {
    if (check.landingFolder && fs.existsSync(check.landingFolder)) {
      if (check.state('unpack') === 'pending') check.step('unpack', 'done');
      await this.finishKeitaro(check);
      return;
    }
    if (!check.zip) check.zip = await this.archives.get(check.id);
    if (!check.zip) return;
    const unpacked = unpackZip(check.zip, this.workdir.directory(check.id));
    check.projectPath = unpacked.projectPath;
    check.landingFolder = unpacked.landingFolder;
    check.zip = null;
    if (check.state('unpack') === 'pending' || check.state('unpack') === 'running' || check.state('unpack') === 'retrying') {
      check.step('unpack', 'done');
    }
    await this.finishKeitaro(check);
  }

  private async finishKeitaro(check: CheckRecord): Promise<void> {
    if (!check.keitaro || !check.landingFolder) return;
    const marker = path.join(this.workdir.directory(check.id), 'keitaro-served');
    if (fs.existsSync(marker)) return;
    try {
      await materializeServedPage(check.landingFolder, (assetPath) => this.keitaro.fetchAsset(assetPath, check.signal));
      await this.archives.put(check.id, packLanding(check.landingFolder));
      fs.writeFileSync(marker, '1');
    } catch (error) {
      if (check.aborted || isAbort(error)) throw error instanceof Error ? error : abortError();
      const text = error instanceof Error ? error.message : 'Не удалось собрать страницу Кейтаро';
      check.step('unpack', 'failed', text);
      throw new Error('keitaro-assemble-failed');
    }
  }

  private async raiseStand(check: CheckRecord): Promise<boolean> {
    try {
      await withAttempts(ATTEMPTS, async (attempt) => {
        check.step('stand', attempt === 1 ? 'running' : 'retrying');
        if (!check.landingFolder) throw new Error('no-landing');
        const indexName = fs.existsSync(path.join(check.landingFolder, 'index.html')) ? 'index.html' : 'index.php';
        if (!fs.existsSync(path.join(check.landingFolder, indexName))) throw new Error('no-index');
        check.standUrl = this.preview.standUrl(check.id, indexName, check.previewToken);
        check.standReady = true;
      });
      check.step('stand', 'done');
      return true;
    } catch {
      check.standReady = false;
      check.standUrl = null;
      check.step('stand', 'failed', 'Сбой развёртывания после повторов');
      return false;
    }
  }

  private async captureVisual(check: CheckRecord, standOk: boolean): Promise<Buffer | null> {
    if (!standOk || !wantsVisualCapture(this.config.visualMode, check.standUrl)) return null;
    const chromePath = resolveChromeExecutable(this.config.visualChromePath);
    if (!chromePath) throw new Error('Chrome не найден');
    try {
      return await captureStandJpeg(check.standUrl as string, chromePath);
    } catch (error) {
      this.logger.error(`visual capture failed: ${captureDetail(error)}`);
      return null;
    }
  }

  private async runAi(check: CheckRecord, screenshot: Buffer | null): Promise<void> {
    if (check.state('ai') === 'done' || check.state('ai') === 'skipped' || check.state('ai') === 'failed') return;
    this.throwIfAborted(check);
    check.step('ai', 'running');
    const previewTask = this.resolveLandingPreview(check.card.uuid);
    const checkDate = new Date().toISOString().slice(0, 10);
    let materials: AiMaterials | null = null;
    let rawHtml: string | null = null;
    try {
      if (check.landingFolder && fs.existsSync(check.landingFolder)) {
        materials = buildAiMaterials(check.landingFolder, check.card.name, checkDate);
        rawHtml = readLandingIndexHtml(check.landingFolder);
      }
    } catch (error) {
      this.logger.error(`ai materials failed: ${error instanceof Error ? error.name : 'error'}`);
    }
    const formOptions = {
      formHtml: resolveStandFormHtml(this.config.standFormHtml, check.card.countries),
      brandName: check.keitaro?.kind === 'offer' ? check.card.name : this.config.standBrandName,
      cdnBase: this.preview.cdnBaseFor(check.id),
      isolated: !check.actionsAllowed,
      keitaro: check.keitaro != null,
    };
    if (materials && rawHtml != null) {
      const fallback = pageTextForAi(rawHtml, formOptions, null);
      materials = { ...materials, pageText: fallback.pageText, textTruncated: fallback.textTruncated };
    }
    const outlet = materials ? matchNamedOutlet(outletFromCardName(check.card.name), check.card.name) : null;
    const modelBrowser =
      this.config.aiMode === 'real' ||
      check.aiProfile.id === 'grok' ||
      check.aiProfile.id === 'qwen' ||
      nanoGptProfile(check.aiProfile.id) != null;
    const chromePath = modelBrowser ? resolveChromeExecutable(this.config.visualChromePath) : '';
    const search = factSearchForCheck(this.config, check.aiProfile);
    const factNames = factLookupNames(materials?.person);
    const factsPromise = search
      ? loadFactSheet({
          person: factNames.person,
          people: factNames.people,
          checkDate,
          languages: check.card.languages,
          countries: check.card.countries,
          search,
        })
      : Promise.resolve(null);
    let reference: OutletReferenceShots | null = null;
    let pageRendered = false;
    if (chromePath && (outlet || check.standUrl)) {
      const captured = await captureQaSurfaces({
        chromePath,
        outletUrl: outlet?.url ?? null,
        standUrl: check.standUrl,
      });
      reference = captured?.outlet ?? null;
      if (materials && rawHtml != null && captured) {
        const chosen = pageTextForAi(rawHtml, formOptions, captured.pageText);
        materials = { ...materials, pageText: chosen.pageText, textTruncated: chosen.textTruncated };
        pageRendered = chosen.source === 'rendered';
      }
    }
    if (modelBrowser && !chromePath && (outlet || check.standUrl)) {
      this.logger.error('browser capture skipped: chrome not found');
    } else if (chromePath && check.standUrl && !pageRendered) {
      this.logger.error('rendered text capture failed');
    }
    const facts = await factsPromise;
    if (outlet && chromePath && !reference) {
      this.logger.error(`outlet capture failed: ${outlet.name}`);
    }
    const landingPreviewUrl = await previewTask;
    this.throwIfAborted(check);
    const previewPage = await this.captureLandingPreview(landingPreviewUrl, chromePath, modelBrowser);
    const previewText = previewPage.pageText.trim()
      ? pageTextForAi(rawHtml ?? '', formOptions, previewPage.pageText)
      : null;
    if (previewText) {
      pageRendered = true;
      if (materials) {
        materials = { ...materials, pageText: previewText.pageText, textTruncated: previewText.textTruncated };
      }
    }
    const outletRef =
      outlet && reference
        ? { name: outlet.name, url: outlet.url, header: reference.header, footer: reference.footer }
        : null;
    try {
      const result = await withAttempts(ATTEMPTS, async (attempt) => {
        if (check.aborted) throw new HaltAttempts(abortError());
        if (attempt > 1) check.step('ai', 'retrying');
        const rules = await this.rules.current();
        const languages = effectiveLanguages(check.card.languages, rules);
        check.effectiveLanguages = languages;
        return this.reviewer(check).review({
          name: check.card.name,
          languages,
          countries: check.card.countries,
          standUrl: check.standUrl,
          landingPreviewUrl,
          previewShots: previewPage.shots,
          previewPageText: !!previewText,
          files: [],
          screenshot,
          checkDate,
          outlet: outletRef,
          landingHeader: reference?.landingHeader ?? null,
          landingFooter: reference?.landingFooter ?? null,
          factSheet: facts ? { person: facts.person, ...(facts.people ? { people: facts.people } : {}) } : null,
          fxRates: facts?.fx ?? null,
          pageTextRendered: pageRendered,
          ...(materials
            ? {
                pageText: materials.pageText,
                person: materials.person,
                images: materials.images,
                commentAvatars: materials.commentAvatars,
                indexFile: materials.indexFile,
              }
            : previewText
              ? { pageText: previewText.pageText }
              : {}),
        });
      });
      if (result.skipped) {
        check.aiBlock = {
          status: AI_STATUS_SKIPPED,
          findings: [],
          decision: check.aiBlock?.decision ?? null,
          mode: 'stub',
        };
        check.step('ai', 'skipped');
        return;
      }
      if (result.ai_requests) check.aiRequests = result.ai_requests;
      if (result.usage && typeof result.usage === 'object') {
        await this.costs.record(result.usage);
      }
      const ready: AiBlock = {
        status: AI_STATUS_READY,
        findings: sanitizeReport(completeFindings(result.findings)),
        decision: check.aiBlock?.decision ?? null,
        mode: 'real',
      };
      if (result.report) {
        const { report_markdown, general, checks, clarifications } = result.report;
        const images = materials?.images ?? [];
        check.aiBlock = sanitizeReport({
          ...ready,
          schema_version: 2,
          report_markdown,
          general,
          checks,
          clarifications,
          meta: {
            instruction_sha: createHash('sha256').update(QA_INSTRUCTION).digest('hex'),
            images_sent: images.length,
            text_truncated: materials?.textTruncated ?? false,
            vision: images.length > 0 || !!screenshot || !!outletRef || previewPage.shots.length > 0,
            outlet_url: outletRef?.url ?? null,
            fact_source: factSourceLabel(facts),
            fx_date: facts?.fx?.date ?? null,
            person_from_name: materials?.person.from_land_name ?? null,
            person_from_text: materials?.person.from_page_text ?? null,
            person_conflict: materials?.person.conflict ?? false,
          },
        });
      } else {
        check.aiBlock = ready;
      }
      check.step('ai', 'done');
    } catch (error) {
      if (isAbort(error) || check.aborted) throw error instanceof Error ? error : abortError();
      check.aiBlock = {
        status: AI_STATUS_ERROR,
        findings: [],
        decision: check.aiBlock?.decision ?? null,
        mode: 'real',
      };
      const detail = error instanceof AiCallError ? error.detail : '';
      check.step('ai', 'failed', detail ? `Ошибка ИИ после повторов: ${detail}` : 'Ошибка ИИ после повторов');
    }
  }

  private async resolveLandingPreview(landerUuid: string): Promise<string | null> {
    if (!previewLinkConfigured(this.config)) {
      this.logger.error('landing preview link skipped: preview uuid is not configured');
      return null;
    }
    try {
      const url = await this.aio.landingPreviewLink(landerUuid);
      if (!url || !isHttpUrl(url)) {
        this.logger.error('landing preview link failed');
        return null;
      }
      return url;
    } catch {
      this.logger.error('landing preview link failed');
      return null;
    }
  }

  private reviewer(check: CheckRecord): AiClient {
    if (check.aiProfile.id === 'grok') {
      return new GrokBuildAiClient(this.config, this.grokProbe.spawn, () => this.grokProbe.command());
    }
    if (check.aiProfile.id === 'qwen') return new QwenAiClient(this.config);
    const nano = nanoGptProfile(check.aiProfile.id);
    if (nano) return new NanoGptAiClient(this.config, nano.model);
    return this.ai;
  }

  private async captureLandingPreview(
    url: string | null,
    aiChromePath: string,
    modelBrowser: boolean,
  ): Promise<{ pageText: string; shots: Buffer[] }> {
    const empty = { pageText: '', shots: [] as Buffer[] };
    if (!url) return empty;
    const wantsBrowser = modelBrowser || this.config.visualMode === 'real';
    if (!wantsBrowser) return empty;
    const chromePath = modelBrowser ? aiChromePath : resolveChromeExecutable(this.config.visualChromePath);
    if (!chromePath) {
      this.logger.error('landing preview capture skipped: chrome not found');
      return empty;
    }
    try {
      const captured = await capturePreviewPage(url, chromePath);
      if (!captured.pageText.trim() && captured.shots.length === 0) {
        this.logger.error('landing preview capture failed');
      }
      return captured;
    } catch (error) {
      this.logger.error(`landing preview capture failed: ${captureDetail(error)}`);
      return empty;
    }
  }

  private async runLighthouse(check: CheckRecord): Promise<void> {
    if (check.state('lighthouse') === 'done' || check.state('lighthouse') === 'skipped' || check.state('lighthouse') === 'failed') {
      return;
    }
    this.throwIfAborted(check);
    if (this.lighthouse.mode() === 'stub') {
      check.lighthouseBlock = { status: LH_STATUS_SKIPPED, mobile: null, desktop: null, mode: 'stub' };
      check.step('lighthouse', 'skipped');
      return;
    }
    if (!check.standUrl) {
      check.lighthouseBlock = { status: LH_STATUS_ERROR, mobile: null, desktop: null };
      check.step('lighthouse', 'failed', 'Ошибка Lighthouse после повторов');
      return;
    }
    const url = check.standUrl;
    check.step('lighthouse', 'running');
    try {
      const mobile = await withAttempts(ATTEMPTS, async (attempt) => {
        if (check.aborted) throw new HaltAttempts(abortError());
        if (attempt > 1) check.step('lighthouse', 'retrying');
        return this.lighthouse.run(url, 'mobile');
      });
      const desktop = await withAttempts(ATTEMPTS, async (attempt) => {
        if (check.aborted) throw new HaltAttempts(abortError());
        if (attempt > 1) check.step('lighthouse', 'retrying');
        return this.lighthouse.run(url, 'desktop');
      });
      check.lighthouseBlock = { status: LH_STATUS_DONE, mobile, desktop, mode: 'real' };
      check.step('lighthouse', 'done');
    } catch (error) {
      if (isAbort(error) || check.aborted) throw error instanceof Error ? error : abortError();
      check.lighthouseBlock = { status: LH_STATUS_ERROR, mobile: null, desktop: null, mode: 'real' };
      check.step('lighthouse', 'failed', lighthouseFailure(error));
    }
  }

  private async saveReport(check: CheckRecord): Promise<void> {
    if (check.reportSaved) return;
    const rules = await this.rules.current();
    const languages = check.effectiveLanguages ?? effectiveLanguages(check.card.languages, rules);
    const createdAt = new Date().toISOString();
    const payload = sanitizeReport<ReportPayload>({
      report_id: check.id,
      human_id: check.card.human_id,
      name: check.card.name,
      owner_login: check.ownerLogin,
      created_at: createdAt,
      countries: [...check.card.countries],
      languages,
      steps: check.steps.map((step) => ({
        name: step.name,
        state: step.state,
        ...(step.message ? { message: step.message } : {}),
      })),
      static: check.staticBlock,
      ai: check.aiBlock,
      lighthouse: check.lighthouseBlock,
      replaced_previous_stand: check.replaced_previous_stand,
      ...(check.aiRequests ? { ai_requests: check.aiRequests } : {}),
      ai_profile: { id: check.aiProfile.id, label: check.aiProfile.label },
      ...(check.keitaro ? { source: 'keitaro' as const, keitaro_kind: check.keitaro.kind } : {}),
    });
    await this.reports.insert({
      id: check.id,
      human_id: check.card.human_id,
      owner_login: check.ownerLogin,
      created_at: createdAt,
      payload,
    });
    await this.checkStats.recordSavedReport({
      id: check.id,
      created_at: createdAt,
      owner_login: check.ownerLogin,
      payload,
    });
    check.reportSaved = true;
    check.step('report', 'done');
  }

  private skipPending(check: CheckRecord): void {
    for (const step of check.steps) {
      if (step.name === 'report') continue;
      if (step.state === 'pending' || step.state === 'running' || step.state === 'retrying' || step.state === 'waiting_user') {
        step.state = 'skipped';
      }
    }
  }

  private throwIfAborted(check: CheckRecord): void {
    if (check.aborted) throw abortError();
  }
}

const PERMANENT_UNPACK_CODES = new Set(['EROFS', 'EPERM', 'EACCES', 'ENOSPC', 'ENOENT', 'ENOTDIR', 'EISDIR']);

function factLookupNames(
  person: { from_land_name: string | null; resolved: string | null } | undefined,
): { person: string | null; people?: string[] } {
  const land = person?.from_land_name?.split(' + ').map((part) => part.trim()).filter(Boolean) ?? [];
  if (land.length > 1) return { person: null, people: land };
  const single = person?.resolved?.trim() || null;
  return { person: single };
}

function factSourceLabel(
  facts: { person: { source: string } | null; people?: Array<{ person: { source: string } | null }> } | null,
): string | null {
  if (!facts) return null;
  if (facts.people && facts.people.length > 1) {
    const sources = facts.people.map((item) => item.person?.source).filter((source): source is string => !!source);
    return sources.length ? sources.join('; ') : null;
  }
  return facts.person?.source ?? null;
}

function blocksStaticGate(items: StaticItem[]): boolean {
  return items.some((entry) => {
    if (entry.status !== 'failed') return false;
    if (entry.name === STATIC_CHECK_NAMES.structure) return false;
    if (entry.name === STATIC_CHECK_NAMES.split) {
      return entry.findings.some((finding) => splitFindingBlocks(finding.text));
    }
    if (entry.findings.length === 0) return true;
    return entry.findings.some((finding) => !isLandingResolveError(finding.text));
  });
}

function splitFindingBlocks(text: string): boolean {
  if (isLandingResolveError(text)) return false;
  return text !== MERGED_SPLIT_UNAVAILABLE && text !== MERGED_SPLIT_UNPACK_FAILED;
}

function permanentUnpackError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (
    error.message === 'no-zip' ||
    error.message === 'Недопустимый путь в архиве' ||
    error.message === UNPACK_TOO_LARGE ||
    error.message === 'Не удалось определить каталог ленда'
  ) {
    return true;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return !!code && PERMANENT_UNPACK_CODES.has(code);
}

function unpackFailureText(error: unknown): string {
  const base = 'Сбой распаковки после повторов';
  if (!(error instanceof Error)) return base;
  if (error.message === 'no-zip') return `${base}: нет архива`;
  if (error.message === 'Недопустимый путь в архиве' || error.message === UNPACK_TOO_LARGE || error.message === 'Не удалось определить каталог ленда') {
    return `${base}: ${error.message}`;
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (code && PERMANENT_UNPACK_CODES.has(code)) return `${base}: ${code}`;
  return base;
}

function publicOfferUrl(value: string): string | null {
  if (!isHttpUrl(value)) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) return null;
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|169\.254\.)/.test(host)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function captureDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : 'capture failed';
  return message
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/([?&])t=[^&\s]+/gi, '$1t=[redacted]')
    .slice(0, 200);
}

function aioFailureDetail(error: unknown): string {
  if (!(error instanceof Error) || !error.message.startsWith('Сбой вызова AIO')) return '';
  return error.message.slice('Сбой вызова AIO'.length).replace(/^:\s*/, '');
}

function downloadFailureText(error: unknown): string {
  const base = 'Сбой скачивания файла после повторов';
  if (error instanceof AioDownloadError) {
    if (error.status !== null) return `${base}: HTTP ${error.status}`;
    if (error.message.includes('обрыв тела')) return `${base}: обрыв тела`;
    if (error.message.includes('адрес отклонён')) return `${base}: адрес отклонён`;
    return `${base}: сеть`;
  }
  if (error instanceof Error && error.message === 'no-file') return `${base}: нет файла`;
  return base;
}

function lighthouseFailure(error: unknown): string {
  const base = 'Ошибка Lighthouse после повторов';
  if (error instanceof Error && error.message === 'Chrome не найден') return `${base}: Chrome не найден`;
  return base;
}