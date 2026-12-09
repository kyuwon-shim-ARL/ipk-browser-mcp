import { z } from "zod";
import * as fs from "fs";
import { SessionManager } from "../browser/session.js";
import { textResult } from "../util.js";
import { validateAttachmentPath } from "../security/attachment-path.js";
import { audit, beginRun } from "../internal/audit.js";
import { checkOrgPolicy } from "../policy/org-policy.js";
import { reviewAttachments, ATTACHMENT_KINDS, type AttachmentInput, type AttestationException } from "../policy/attachment-review.js";
import { checkFieldRules, FieldRulesUnavailable, type Rulebook } from "../policy/field-rules.js";
import { loadProfile, type Profile } from "../profile/profile.js";
import { checkTravelRequestParams, checkAttachmentSlot, slotSelector, parseCardNo, transportRuleKey, type TravelDocSlot } from "../forms/travel-request.js";
import { checkWorkingRows, type WorkingRow } from "../forms/working.js";
import { findOwnApprovedTravelRequest, buildDomesticReportFields, readReportContentFields, reportIsEmpty, REPORT_CONTENT_FIELDS, normalizeFormCode } from "../forms/travel-report.js";
import { fetchTravelRequestPrecedents, readDraftText, diffAgainstPractice, type PrecedentSet } from "../precedent/fetch.js";
import { parseTravelRequestDoc } from "../precedent/travel-request-doc.js";
import { normalizeCardSubject, isPreviewBlockedRequest, summarizeCapturedForm, isMeetingAccount, isOvertimeAccount, isOverseasItSubscription, budgetPopupRefusals } from "../forms/card-er.js";
import { cardErAuthorizationPath, consumeCardErDraftAuthorization, type CardErDraftAuthorization } from "../forms/card-er-authorization.js";
import { detectSubmittedOnDocumentView } from "../browser/card-er-location.js";
import { confirmDraftResult, listHasDoc } from "../browser/draft-guard.js";
import {
  navigateToForm,
  setFieldValue,
  setSelectValue,
  setRequiredField,
  setRequiredSelect,
  setFormMode,
  submitForm,
  serializeFormFields,
  submitTravelReportDraft,
} from "../browser/iframe-helper.js";
import type { CascadeStep } from "../browser/iframe-helper.js";
import {
  Config,
  FormType,
  LEAVE_TYPES,
  LEAVE_NAMES,
  ATTACHMENT_REQUIRED_LEAVES,
  BUDGET_TRANSFER_CODES,
} from "../types.js";
import * as path from "path";
import { fileURLToPath } from "url";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import { FORM_REGISTRY } from "../form-registry.js";

// ─── Template-driven generic form filler ───────────────────────────────────

type WidgetType = "text" | "select" | "date" | "checkbox" | "radio" | "textarea" | "file_upload" | "account_lookup" | "rich_text";

interface PostAction {
  /** Action type */
  action: "click_button" | "wait_selector" | "iframe_switch" | "assert_value";
  /** CSS selector target */
  target?: string;
  /** Expected or input value */
  value?: string;
}

/** Field schema entry from a template JSON */
interface TemplateFieldSchema {
  type: string;
  dom_name: string | null;
  dom_type?: string;
  required?: boolean;
  /** Explicit CSS selector override — used instead of auto-generating from dom_name */
  dom_selector?: string;
  /** Multiple fallback selectors — tried in order (for fields with variant DOM names) */
  dom_selectors?: string[];
  /** Explicit widget type for genericFillForm dispatch (overrides type-based dispatch) */
  widget_type?: WidgetType;
  /** Declarative post-fill actions executed after this field is set */
  post_actions?: PostAction[];
  /** For file_upload: which userData key holds file path(s) (default: same as fieldKey) */
  file_paths_key?: string;
  /** For account_lookup: row index in account_str[], account_code[], etc. (default: 1) */
  account_row_idx?: number;
  /** For account_lookup: approve_type to pass to pr_account_sel.php (default: form's appFrmCode) */
  account_approve_type?: string;
  [key: string]: any;
}

/** Hook definition for pre/post fill or evaluate actions */
interface FillHook {
  trigger: "pre_fill" | "post_fill" | "evaluate";
  /** JavaScript function body to execute via frame.evaluate(). Receives `userData` as argument. */
  fn: (frame: any, page: any, userData: Record<string, any>) => Promise<void>;
}

/**
 * Execute declarative post-fill actions on a frame.
 */
async function executePostActions(frame: any, actions: PostAction[]): Promise<void> {
  for (const act of actions) {
    if (act.action === "wait_selector" && act.target) {
      await frame.waitForSelector(act.target, { timeout: 5000 }).catch(() => null);
    } else if (act.action === "click_button" && act.target) {
      await frame.locator(act.target).click().catch(() => null);
    } else if (act.action === "assert_value" && act.target && act.value) {
      // Soft assert — logs but doesn't throw
      const actual = await frame.evaluate(
        (args: { sel: string }) => {
          const el = document.querySelector(args.sel) as HTMLInputElement | null;
          return el ? el.value : null;
        },
        { sel: act.target }
      ).catch(() => null);
      if (actual !== act.value) {
        console.warn(`[genericFillForm] assert_value failed: ${act.target} expected "${act.value}" got "${actual}"`);
      }
    }
    // iframe_switch not implemented at field level
  }
}

/**
 * Generic form filler that iterates a template's field_schema and sets DOM values
 * based on dom_name. Skips fields where dom_name is null (derived/computed).
 *
 * @param frame  - The Playwright Frame for the form
 * @param fieldSchema - template.field_schema object
 * @param userData - Map of field keys → user-supplied values
 * @param hooks - Optional hooks for pre/post fill or complex evaluate logic
 * @param opts - Optional extended options for new widget types (file_upload, account_lookup)
 */
/**
 * Confirm each field still holds what was written, and put back anything the form undid.
 *
 * One re-apply, then fail. If a value will not stay after being restored once, something
 * on the page is actively rejecting it, and submitting would produce a document whose
 * contents are not the ones that were asked for.
 */
async function verifyIntendedValues(
  frame: any,
  intended: { selector: string; value: string; key: string }[]
): Promise<void> {
  if (intended.length === 0) return;

  type Reverted = { key: string; selector: string; want: string; got: string };
  const reverted: Reverted[] = await frame.evaluate((items: { selector: string; value: string; key: string }[]) => {
    const out: { key: string; selector: string; want: string; got: string }[] = [];
    for (const it of items) {
      const el = document.querySelector(it.selector) as HTMLInputElement | null;
      if (!el) continue; // absent fields are already reported by setRequiredField
      if (String(el.value) !== it.value) {
        out.push({ key: it.key, selector: it.selector, want: it.value, got: String(el.value) });
      }
    }
    return out;
  }, intended);

  if (reverted.length === 0) return;

  for (const r of reverted) {
    audit({ action: "field_write", field: r.selector, value: r.want, ok: true });
  }
  await frame.evaluate((items: { selector: string; want: string }[]) => {
    for (const it of items) {
      const el = document.querySelector(it.selector) as HTMLInputElement | null;
      if (!el) continue;
      el.value = it.want;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }, reverted.map((r: Reverted) => ({ selector: r.selector, want: r.want })));

  const stillWrong = await frame.evaluate((items: { key: string; selector: string; want: string }[]) => {
    const out: string[] = [];
    for (const it of items) {
      const el = document.querySelector(it.selector) as HTMLInputElement | null;
      if (el && String(el.value) !== it.want) out.push(`${it.key} (wanted '${it.want}', has '${el.value}')`);
    }
    return out;
  }, reverted);

  if (stillWrong.length > 0) {
    throw new Error(
      `FIELD_REVERTED: the form undid ${stillWrong.length} value(s) and would not keep them ` +
        `after being set again: ${stillWrong.join(", ")}. Submitting would file a document ` +
        `that does not hold what was asked for.`
    );
  }
}

/**
 * Confirm each select still holds the value we chose AND is still part of what the form
 * shows. A form that hides a select in response to another field (display:none) has
 * decided that value is not on the document, whatever the DOM still says.
 */
async function verifySelectsHeld(frame: any, wanted: [string, unknown][]): Promise<void> {
  const items = wanted.filter(([, v]) => v != null && v !== "").map(([name, v]) => ({ name, value: String(v) }));
  if (items.length === 0) return;
  const bad: { name: string; want: string; got: string; hidden: boolean }[] = await frame.evaluate(
    (items: { name: string; value: string }[]) => {
      const out: { name: string; want: string; got: string; hidden: boolean }[] = [];
      for (const it of items) {
        const el = document.querySelector(`select[name="${it.name}"]`) as HTMLSelectElement | null;
        if (!el) continue;
        const hidden = el.offsetParent === null;
        if (el.value !== it.value || hidden) out.push({ name: it.name, want: it.value, got: el.value, hidden });
      }
      return out;
    },
    items
  );
  if (bad.length === 0) return;
  for (const b of bad) audit({ action: "refusal", field: b.name, code: b.hidden ? "SELECT_HIDDEN_BY_FORM" : "SELECT_REVERTED", ok: false });
  throw new Error(
    "SELECT_NOT_HELD: " +
      bad
        .map((b) => (b.hidden ? `${b.name} is hidden by the form (value '${b.got}' would not appear on the document)` : `${b.name} wanted '${b.want}', form has '${b.got}'`))
        .join("; ")
  );
}

async function genericFillForm(
  frame: any,
  fieldSchema: Record<string, TemplateFieldSchema>,
  userData: Record<string, any>,
  hooks?: FillHook[],
  opts?: { page?: any; approveType?: string; baseUrl?: string; budgetType?: string; budgetCode?: string }
): Promise<void> {
  // Execute pre_fill hooks
  if (hooks) {
    for (const hook of hooks) {
      if (hook.trigger === "pre_fill") await hook.fn(frame, null, userData);
    }
  }

  // What we intend each field to hold once filling is done, so it can be read back.
  const intended: { selector: string; value: string; key: string }[] = [];

  for (const [fieldKey, schema] of Object.entries(fieldSchema)) {
    // Skip fields with no DOM mapping
    if (!schema.dom_name) continue;

    // Skip if no user data for this field
    const value = userData[fieldKey];
    if (value === undefined || value === null || value === "") continue;

    const strValue = String(value);
    const domName = schema.dom_name;
    const fieldType = schema.type;

    // Handle multi-selector fallback (dom_selectors) — try each in order
    if (schema.dom_selectors) {
      for (const sel of schema.dom_selectors) {
        if (fieldType === "select") {
          await setSelectValue(frame, sel, strValue);
        } else {
          await setFieldValue(frame, sel, strValue);
        }
      }
      continue;
    }

    // Resolve effective widget type: explicit widget_type overrides type
    const widgetType = schema.widget_type || fieldType;

    if (widgetType === "file_upload") {
      // Dispatch to attachFiles primitive
      const pathsKey = schema.file_paths_key || fieldKey;
      const rawPaths = userData[pathsKey] ?? value;
      const paths: string[] = Array.isArray(rawPaths) ? rawPaths : [String(rawPaths)];
      const validPaths = paths.filter(Boolean);
      if (validPaths.length > 0) {
        const { attachFiles } = await import("../internal/primitives/attachment.js");
        await attachFiles(frame, validPaths);
      }
      if (schema.post_actions) {
        await executePostActions(frame, schema.post_actions);
      }
      continue;
    }

    if (widgetType === "account_lookup") {
      // Dispatch to account primitive (needs page from opts)
      if (opts?.page && opts?.baseUrl && opts?.budgetCode) {
        const { fetchAccountCodes, setAccountCodeOnRow } = await import("../internal/primitives/account.js");
        const codes = await fetchAccountCodes(opts.page, {
          baseUrl: opts.baseUrl,
          budgetType: opts.budgetType || "02",
          budgetCode: opts.budgetCode,
          approveType: schema.account_approve_type || opts.approveType || "AppFrm-021",
        });
        const strVal = String(value);
        const match = codes.find((c) => c.code === strVal) ||
          codes.find((c) => c.label.toLowerCase().includes(strVal.toLowerCase()));
        if (match) {
          const rowIdx = schema.account_row_idx ?? 1;
          await setAccountCodeOnRow(frame, rowIdx, match);
        }
      }
      if (schema.post_actions) {
        await executePostActions(frame, schema.post_actions);
      }
      continue;
    }

    // Build selector: explicit dom_selector override OR auto-generate from dom_name
    if (fieldType === "select") {
      const selector = schema.dom_selector || `select[name="${domName}"]`;
      if (schema.required) {
        await setRequiredSelect(frame, selector, strValue, (domName || fieldKey).replace(/\[\]/g, ""));
      } else {
        await setSelectValue(frame, selector, strValue);
      }
    } else if (fieldType === "radio") {
      // Radio buttons handled via hooks — skip in generic fill
      continue;
    } else if (fieldType === "array" || fieldType === "table") {
      // Complex types handled via hooks — skip in generic fill
      continue;
    } else if (fieldType === "hidden") {
      const selector = schema.dom_selector || `input[name="${domName}"]`;
      await setFieldValue(frame, selector, strValue);
    } else {
      // text, date, time, number, integer, textarea
      const selector = schema.dom_selector || `input[name="${domName}"], textarea[name="${domName}"]`;
      if (schema.required) {
        await setRequiredField(frame, selector, strValue, (domName || fieldKey).replace(/\[\]/g, ""));
      } else {
        await setFieldValue(frame, selector, strValue);
      }
      intended.push({ selector, value: strValue, key: fieldKey });
    }
  }

  // Read back what was written. These forms recompute on change - the leave form's
  // .usrCalendar handler rebuilds the row and clears using_type[] - so a field set earlier
  // can be silently reverted by a field set later. Without this the form rejects the
  // submission naming something the caller never knew had been undone.
  await verifyIntendedValues(frame, intended);

  // Execute post_fill hooks
  if (hooks) {
    for (const hook of hooks) {
      if (hook.trigger === "post_fill") await hook.fn(frame, null, userData);
    }
  }

  // Execute evaluate hooks
  if (hooks) {
    for (const hook of hooks) {
      if (hook.trigger === "evaluate") await hook.fn(frame, null, userData);
    }
  }
}

// ─── End generic form filler ────────────────────────────────────────────────

/**
 * Load field_schema from a form template JSON file.
 * Returns null if the template doesn't exist or lacks field_schema.
 */
function loadTemplateFieldSchema(formType: string): Record<string, TemplateFieldSchema> | null {
  const registry = FORM_REGISTRY[formType as keyof typeof FORM_REGISTRY];
  if (!registry) return null;

  // Same two-levels-up convention as loadPublicRulebook's form_templates/ lookup
  // (dist/ipk-browser-mcp.mjs -> repo root). Running the TS source directly (vitest, no
  // bundling) sits one directory deeper (src/tools/ -> ipk-browser-mcp/, not repo root),
  // so that candidate is tried too rather than only ever working after a build.
  for (const projectRoot of [path.resolve(__dirname, "..", ".."), path.resolve(__dirname, "..", "..", "..")]) {
    const templatePath = path.join(projectRoot, "form_templates", registry.templateFile);
    try {
      const raw = fs.readFileSync(templatePath, "utf-8");
      const template = JSON.parse(raw);
      return template.field_schema || null;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Load rules/public/<AppFrm>.json (field-rules.ts, shared-knowledge-v4 B1/B3) for this
 * form type, plus an optional private pack (a curator-distributed zip the person has
 * unpacked locally) and their profile - see field-rules.ts for the stub semantics.
 * Returns null when no public rulebook ships for this form yet (not every AppFrm has
 * been migrated); a missing rulebook is not checked, same as a missing template.
 */
function loadPublicRulebook(formType: string): Rulebook | null {
  const registry = FORM_REGISTRY[formType as keyof typeof FORM_REGISTRY];
  if (!registry) return null;
  // Same two-levels-up convention as loadTemplateFieldSchema's form_templates/ lookup
  // (dist/ipk-browser-mcp.mjs -> repo root). Running the TS source directly (vitest, no
  // bundling) sits one directory deeper (src/tools/ -> ipk-browser-mcp/, not repo root),
  // so that candidate is tried too rather than only ever working after a build.
  for (const projectRoot of [path.resolve(__dirname, "..", ".."), path.resolve(__dirname, "..", "..", "..")]) {
    const rulesPath = path.join(projectRoot, "rules", "public", `${registry.appFrmCode}.json`);
    try {
      return JSON.parse(fs.readFileSync(rulesPath, "utf-8"));
    } catch {
      continue;
    }
  }
  return null;
}

function loadJsonIfPresent(p: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8"));
  } catch {
    return null;
  }
}

/** ~/.config/ipk-browser-mcp/{knowledge/rules,profile.json} - see field-rules.ts and B4. */
function loadFieldRulesOptions(formType: string): { profile?: Profile; privatePack?: Rulebook } {
  const home = process.env.IPK_HOME_DIR ?? process.env.HOME ?? "";
  const profile = loadProfile() ?? undefined;
  const registry = FORM_REGISTRY[formType as keyof typeof FORM_REGISTRY];
  const privatePack = home && registry
    ? (loadJsonIfPresent(path.join(home, ".config", "ipk-browser-mcp", "knowledge", "rules", `${registry.appFrmCode}.json`)) as unknown as Rulebook | undefined)
    : undefined;
  return { profile, privatePack };
}

/**
 * Merge a private pack's fields over the public rulebook's stubs (more specific layer
 * wins - shared-knowledge-v4 C2). A field absent from the pack keeps its public stub.
 */
function mergeRulebook(pub: Rulebook, pack?: Rulebook): Rulebook {
  if (!pack) return pub;
  return { ...pub, fields: { ...pub.fields, ...pack.fields }, conditional: [...(pub.conditional ?? []), ...(pack.conditional ?? [])] };
}

/**
 * Runs field-rules.ts against the *live form's own DOM fields*, right before the save
 * click (submitForm / the mker preview-or-submit branch). It must read the DOM, not the
 * MCP call's params: params carry server-only names (form_type, draft_only,
 * confirm_submit, ...) that no rulebook has ever heard of, while the fields a rulebook
 * actually names (item_desc[], account_str[], ...) are typed onto the page by several
 * steps of a handler, computed selects, and the form's own change handlers - the
 * params the caller sent are not what gets filed. (Passing params directly here is the
 * bug a previous version of this wiring had: every save on a wired form was refused as
 * FORM_RULE_VIOLATION because form_type/draft_only/confirm_submit are not DOM names.)
 *
 * A form with no rulebook shipped at rules/public/<AppFrm>.json yet is not checked
 * (null) - a missing rulebook is "not checked", same as a missing template. A rulebook
 * that exists but the serialized form came back empty IS checked, and fails closed: an
 * unreadable form is exactly the case this gate exists for.
 */
/** Rule keys that span two DOM fields - see transportRuleKey (AppFrm-023 own vehicle). */
async function composeRuleKeys(frame: any, serialized: Record<string, any>): Promise<void> {
  if (typeof serialized.travel_type_code !== "string") return;
  const carType = await frame.evaluate(
    () => (document.querySelector('select[name="car_type"]') as HTMLSelectElement | null)?.value ?? ""
  );
  serialized.travel_type_code = transportRuleKey(serialized.travel_type_code, carType);
}

export async function checkFieldRulesAgainstForm(
  frame: any,
  formType: string
): Promise<{ code: string; message: string; violations: unknown } | null> {
  const pub = loadPublicRulebook(formType);
  if (!pub) return null; // no rulebook shipped for this form yet
  const { profile, privatePack } = loadFieldRulesOptions(formType);
  const book = mergeRulebook(pub, privatePack);

  const serialized = (await serializeFormFields(frame, Object.keys(book.fields))) ?? {};
  await composeRuleKeys(frame, serialized);
  if (Object.keys(serialized).length === 0) {
    audit({ action: "refusal", code: "FIELD_RULES_UNAVAILABLE", ok: false });
    return {
      code: "FORM_RULE_VIOLATION",
      message: `${book.form}: the form's own fields could not be read (empty or unreadable serialization) - refusing to save unchecked.`,
      violations: [],
    };
  }

  let result;
  try {
    const env = {
      IPK_GROUP_LEADER: process.env.IPK_GROUP_LEADER,
      IPK_SUBSTITUTE_NAME: process.env.IPK_SUBSTITUTE_NAME,
      IPK_EMERGENCY_ADDRESS: process.env.IPK_EMERGENCY_ADDRESS,
      IPK_EMERGENCY_TELEPHONE: process.env.IPK_EMERGENCY_TELEPHONE,
    };
    result = checkFieldRules(book, serialized, { profile, env, unknownFields: "warn" });
  } catch (e) {
    if (e instanceof FieldRulesUnavailable) {
      audit({ action: "refusal", code: "FIELD_RULES_UNAVAILABLE", ok: false });
      return { code: "FORM_RULE_VIOLATION", message: e.message, violations: [] };
    }
    throw e;
  }
  if (result.blocks.length === 0) return null;
  for (const v of result.blocks) audit({ action: "refusal", code: "FIELD_RULE_VIOLATION", field: v.field, ok: false });
  return { code: "FORM_RULE_VIOLATION", message: result.blocks.map((v) => `[${v.field}] ${v.message}`).join("\n"), violations: result.blocks };
}

/**
 * The non-refusing counterpart to checkFieldRulesAgainstForm: same rulebook load,
 * serialization and checkFieldRules call, but returns the raw { blocks, warnings }
 * instead of collapsing a block into a refusal (or a clean result into null). Used by
 * buildDryRunPreview and by card_expense_rd's dry_run path, which cannot use
 * buildDryRunPreview itself (its own preview, previewCardExpenseRD, is what unloads the
 * page under the network cut - see that function's "card_expense_rd has no draft state"
 * note). Returns null when no rulebook ships for this form yet, same as
 * checkFieldRulesAgainstForm / loadPublicRulebook.
 */
async function checkFieldRulesRaw(frame: any, formType: string): Promise<{ blocks: unknown[]; warnings: unknown[] } | null> {
  const pub = loadPublicRulebook(formType);
  if (!pub) return null;
  const book = mergeRulebook(pub, loadFieldRulesOptions(formType).privatePack);
  const knownNames = Object.keys(book.fields);
  const serialized = (await serializeFormFields(frame, knownNames)) ?? {};
  await composeRuleKeys(frame, serialized);
  if (Object.keys(serialized).length === 0) {
    // Mirror checkFieldRulesAgainstForm's fail-closed refusal: an unreadable form is
    // exactly the case this gate exists for, so dry_run must surface it too, not report
    // a clean field_rule_result for a form it never actually read.
    return { blocks: [{ field: "(form)", scope: "form", message: "form fields unreadable" }], warnings: [] };
  }

  const { profile } = loadFieldRulesOptions(formType);
  const env = {
    IPK_GROUP_LEADER: process.env.IPK_GROUP_LEADER,
    IPK_SUBSTITUTE_NAME: process.env.IPK_SUBSTITUTE_NAME,
    IPK_EMERGENCY_ADDRESS: process.env.IPK_EMERGENCY_ADDRESS,
    IPK_EMERGENCY_TELEPHONE: process.env.IPK_EMERGENCY_TELEPHONE,
  };
  try {
    return checkFieldRules(book, serialized, { profile, env, unknownFields: "warn" });
  } catch (e) {
    if (e instanceof FieldRulesUnavailable) {
      return { blocks: [{ field: "(form)", scope: "form", message: e.message }], warnings: [] };
    }
    throw e;
  }
}

/**
 * dry_run: runs the full pipeline (param validation, org-policy, navigation, fill,
 * field-rules on the serialized form - everything checkFieldRulesAgainstForm would run)
 * and STOPS here, before any save/draft/submit call. Called from the one chokepoint in
 * each submit* handler right before its save helper (setFormMode/submitForm,
 * submitTravelReportDraft, or card_expense_rd's own preview) - see
 * test/tools/dry-run.test.ts's save-helper-never-called spies for the structural
 * guarantee. Never writes anything: at most reads the DOM (serializeFormFields) and
 * takes a screenshot (same read-only call every other screenshot path uses).
 *
 * Unlike checkFieldRulesAgainstForm, this never refuses on a field-rule block - a block
 * found here is exactly the kind of thing dry_run exists to surface, not hide behind a
 * refusal. (Domestic travel report: dry_run also means REPORT_ALREADY_EXISTS does not
 * refuse either - submitTravelReportOnRequest checks dry_run before its own overwrite
 * guard for the same reason; see its own dry_run branch.)
 */
async function buildDryRunPreview(page: any, frame: any, config: Config, formType: string): Promise<Record<string, any>> {
  const pub = loadPublicRulebook(formType);
  const book = pub ? mergeRulebook(pub, loadFieldRulesOptions(formType).privatePack) : null;
  const knownNames = book ? Object.keys(book.fields) : [];
  const serialized = (await serializeFormFields(frame, knownNames)) ?? {};

  const fieldRuleResult: { blocks: unknown[]; warnings: unknown[] } = (await checkFieldRulesRaw(frame, formType)) ?? { blocks: [], warnings: [] };

  let screenshot: string | undefined;
  try {
    fs.mkdirSync(config.screenshotDir, { recursive: true, mode: 0o700 });
    const filename = `dry-run-${formType}-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
    const filepath = path.join(config.screenshotDir, filename);
    await page.screenshot({ path: filepath, fullPage: true });
    screenshot = filepath;
    const ttlMs = config.screenshotTtlMinutes * 60 * 1000;
    setTimeout(() => { try { if (fs.existsSync(filepath)) fs.unlinkSync(filepath); } catch { /* ignore */ } }, ttlMs);
  } catch { /* screenshot is best-effort; dry_run still reports fields/rules without it */ }

  return {
    dry_run: true,
    form: formType,
    url: typeof frame.url === "function" ? frame.url() : "",
    fields: serialized,
    field_rule_result: fieldRuleResult,
    warnings: (fieldRuleResult.warnings as { message: string }[]).map((w) => w.message),
    screenshot,
    message: `dry_run: ${formType} filled and checked, nothing saved. ${(fieldRuleResult.blocks as unknown[]).length} field-rule block(s), ${(fieldRuleResult.warnings as unknown[]).length} warning(s).`,
  };
}


/**
 * The ONLY place allowed to call setInputFiles.
 * Every upload path must go through here so validateAttachmentPath can never be bypassed.
 * Enforced by `npm run lint:attachments`.
 */
async function attachFile(frame: any, filePath: string, explicitTarget?: string): Promise<void> {
  const err = validateAttachmentPath(filePath);
  if (err) {
    audit({ action: "refusal", code: "INVALID_ATTACHMENT", validated: false, ok: false });
    throw new Error(`INVALID_ATTACHMENT: ${err}`);
  }
  // Which input the file belongs in depends on the form. The travel request has its own
  // slots (travel_doc_a[]..travel_doc_e[], class travel_file) and its submit check counts
  // *those*, not the generic doc_attach_file[] - so a file put in the generic one attaches
  // and the form still answers "Please attach at least one file."
  const target = explicitTarget ?? await frame.evaluate(() => {
    if (document.querySelector("input.travel_file")) return "input.travel_file";
    // The generic widget renders no slot until file_attach_cnt is set; its onchange
    // (attach_reseth) builds them.
    const cnt = document.querySelector('select[name="file_attach_cnt"]') as HTMLSelectElement | null;
    if (cnt && Number(cnt.value) < 1) {
      cnt.value = "1";
      cnt.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return 'input[name="doc_attach_file[]"]';
  });
  await frame.waitForSelector(target, { state: "attached", timeout: 5000 }).catch(() => null);

  const fileInput = frame.locator(target).first();
  await fileInput.setInputFiles(filePath);

  const landed = await frame.evaluate((sel: string) => {
    const el = document.querySelector(sel) as HTMLInputElement | null;
    return !!(el && el.files && el.files.length > 0);
  }, target);
  if (!landed) {
    audit({ action: "refusal", code: "ATTACHMENT_NOT_ACCEPTED", validated: true, ok: false });
    throw new Error(
      `ATTACHMENT_NOT_ACCEPTED: the file did not attach to '${target}'. The upload slot may ` +
        "not have been created - check file_attach_cnt on this form."
    );
  }
  audit({ action: "upload", validated: true, ok: true });
}

/**
 * Select a value in a <select> only if the form already offers it.
 * Never creates, removes or rewrites options - a value the form never offered is a value
 * the server never agreed to accept.
 *
 * Some option lists are populated by the form's own JS in response to an earlier field
 * (end_time[] is empty until start_time[] changes), so the option is polled for rather
 * than demanded immediately.
 */
async function selectExistingOption(
  frame: any,
  selector: string,
  value: string,
  fieldName: string,
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: { status: string; options: string[]; label?: string; hidden?: boolean } = { status: "no_element", options: [] };

  for (;;) {
    last = await frame.evaluate(
      (args: { selector: string; value: string }) => {
        const el = document.querySelector(args.selector) as HTMLSelectElement | null;
        if (!el) return { status: "no_element", options: [] as string[] };
        const enabled = Array.from(el.options).filter((o) => !o.disabled);
        const options = enabled.map((o) => o.value);
        if (!options.includes(args.value)) {
          return { status: "no_option", options: Array.from(el.options).map((o) => o.value) };
        }
        el.value = args.value;
        el.dispatchEvent(new Event("change", { bubbles: true }));
        // The form's own handler may reject or rewrite the choice; confirm it stuck.
        if (el.value !== args.value) return { status: "reverted", options };
        const label = el.options[el.selectedIndex]?.text?.trim() ?? "";
        return { status: "ok", options, label, hidden: el.offsetParent === null };
      },
      { selector, value }
    );

    if (last.status === "ok") {
      // Value and label go in the log like every other select: without them reconcile and
      // the scorer could not see province/city/transport at all, which is how two drafts
      // went out without a city and every metric called them fine.
      audit({ action: "option_select", field: fieldName, value, label: last.label, fromOfferedOptions: true, hidden: last.hidden, ok: true });
      return;
    }
    if (last.status === "reverted") {
      audit({ action: "refusal", field: fieldName, code: "OPTION_REJECTED", ok: false });
      throw new Error(
        `OPTION_REJECTED: the form reset '${fieldName}' after selecting '${value}'. ` +
          `It is probably not valid together with the other values on this form.`
      );
    }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  if (last.status === "no_element") {
    audit({ action: "refusal", field: fieldName, code: "FIELD_NOT_FOUND", ok: false });
    throw new Error(`FIELD_NOT_FOUND: Required field '${fieldName}' not found (selector: ${selector})`);
  }
  audit({ action: "refusal", field: fieldName, code: "INVALID_OPTION", fromOfferedOptions: false, ok: false });
  throw new Error(
    `INVALID_OPTION: '${value}' is not an option the form offers for '${fieldName}' ` +
      `(waited ${timeoutMs}ms in case the form populates it). ` +
      `Allowed: ${last.options.join(", ") || "(none)"}`
  );
}

/**
 * Check a radio in a group, and confirm it stayed checked.
 *
 * Same rule as the selects: only a value the group actually offers, and never a value
 * assigned without checking that the page kept it.
 */
async function selectRadio(frame: any, name: string, value: string): Promise<void> {
  const outcome = await frame.evaluate(
    (args: { name: string; value: string }) => {
      const all = Array.from(
        document.querySelectorAll(`input[type="radio"][name="${args.name}"]`)
      ) as HTMLInputElement[];
      if (all.length === 0) return { status: "no_element", offered: [] as string[] };
      const offered = all.map((r) => r.value);
      const match = all.find((r) => r.value === args.value);
      if (!match) return { status: "no_option", offered };
      match.click();
      if (!match.checked) {
        match.checked = true;
        match.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return { status: match.checked ? "ok" : "reverted", offered };
    },
    { name, value }
  );

  if (outcome.status === "ok") {
    audit({ action: "option_select", field: name, value, fromOfferedOptions: true, ok: true });
    return;
  }
  audit({ action: "refusal", field: name, code: `RADIO_${outcome.status.toUpperCase()}`, ok: false });
  if (outcome.status === "no_element") {
    throw new Error(`FIELD_NOT_FOUND: no radio group named '${name}' on this form`);
  }
  if (outcome.status === "reverted") {
    throw new Error(`OPTION_REJECTED: the form cleared '${name}' after selecting '${value}'.`);
  }
  throw new Error(
    `INVALID_OPTION: '${value}' is not one of the '${name}' choices. Allowed: ${outcome.offered.join(", ")}`
  );
}

/**
 * Runtime invariant: the total field must equal the sum of the line-item amounts.
 * Catches the case where a total is written directly and the form's own arithmetic
 * (or a later recompute) disagrees with it.
 */
async function assertTotalMatchesItems(frame: any): Promise<void> {
  const check = await frame.evaluate(() => {
    const unparsable: string[] = [];
    // Blank means "not filled in", which is 0. Anything else that is not a number is a
    // value we cannot reason about, and silently coercing it to 0 would hide a mismatch.
    const num = (raw: string | null | undefined, label: string): number => {
      const text = String(raw ?? "").trim();
      if (text === "") return 0;
      const cleaned = text.replace(/[,\s\u00a0]/g, "");
      if (!/^-?\d+(\.\d+)?$/.test(cleaned)) {
        unparsable.push(`${label}='${text}'`);
        return 0;
      }
      return Number(cleaned);
    };
    const totalEl = document.getElementsByName("total_amt")[0] as HTMLInputElement | undefined;
    if (!totalEl) return null;
    const items = Array.from(
      document.querySelectorAll('input[name="item_amount[]"]')
    ) as HTMLInputElement[];
    const filled = items.filter((el) => String(el.value ?? "").trim() !== "");
    if (filled.length === 0) return null;
    const sum = filled.reduce((acc, el, i) => acc + num(el.value, `item_amount[${i}]`), 0);
    const vats = Array.from(
      document.querySelectorAll('input[name="item_amount_vat[]"]')
    ) as HTMLInputElement[];
    const vatSum = vats.reduce((acc, el, i) => acc + num(el.value, `item_amount_vat[${i}]`), 0);
    return { total: num(totalEl.value, "total_amt"), sum, vatSum, unparsable };
  });

  if (!check) return; // form has no comparable line items - nothing to assert
  if (check.unparsable.length > 0) {
    throw new Error(
      `TOTAL_UNVERIFIABLE: cannot read amount(s) ${check.unparsable.join(", ")} as numbers, ` +
        `so the total cannot be checked against the line items.`
    );
  }
  const withVat = check.sum + check.vatSum;
  const ok = check.vatSum > 0 ? check.total === withVat : check.total === check.sum;
  if (!ok) {
    throw new Error(
      `TOTAL_MISMATCH: total_amt=${check.total} but line items sum to ${check.sum}` +
        (check.vatSum > 0 ? ` (+VAT ${check.vatSum} = ${withVat})` : "") +
        `. Refusing to submit a document that disagrees with itself.`
    );
  }
}

export const ipkSubmitFormSchema = {
  form_type: z.enum([
    "leave", "expense", "working", "travel", "travel_request", "budget_transfer",
    // Wave 2 form types
    "travel_settlement", "leave_return", "card_expense", "card_expense_rd", "seminar", "overseas_travel",
  ]).describe("Form type to submit"),

  // card_expense_rd (AppFrm-021) — R&D ER constructed from a corporate card receipt.
  // Required: trseq + appr_no (from corporation_card_list.php Make ER link). Most other
  // fields are auto-filled by the form via the mker=Y URL pattern.
  trseq: z.string().optional().describe("Card receipt transaction sequence (e.g. '26040417102'). Required for card_expense_rd."),
  appr_no: z.string().optional().describe("Card approval number (e.g. '19984403' or 'i5773800' for overseas). Required for card_expense_rd."),
  item_name: z.string().optional().describe("Item name for card_expense_rd row (English). e.g. 'Google Cloud Gemini API service'."),
  seller_en: z.string().optional().describe("English vendor name for card_expense_rd row. e.g. 'Google Cloud Korea LLC'."),
  account_code_label: z.string().optional().describe("Substring/regex to auto-pick account code from Sel_account popup options (e.g. 'IT Software'). If account_code is also given, account_code wins."),
  attachment_paths: z.array(z.string()).optional().describe("Multiple attachment file paths for card_expense_rd. Each file is uploaded to a separate slot. For accounts with a kind requirement (e.g. 410306), use attachments[] instead - this legacy param is refused there without a kind."),
  attachments: z.array(z.object({
    path: z.string(),
    kind: z.enum(ATTACHMENT_KINDS),
    quotes: z.array(z.string()).optional().describe("Text the agent itself read from this file, quoted verbatim - not guessed from the filename. Required to clear program/fee_table/society_receipt attestation on accounts that need it (e.g. 410306)."),
  })).optional().describe("card_expense_rd attachments with a kind label each (card_slip, society_receipt, invoice, permission, fee_table, program, usage, receipt, other). One file = one kind; a duplicate kind is refused. Replaces attachment_path(s) for accounts with a kind requirement."),
  attestation_exception: z.array(z.object({
    kind: z.enum(ATTACHMENT_KINDS),
    date: z.string().optional().describe("YYYY-MM-DD, for a program date that cannot be quoted (e.g. a weekday-only schedule grid)."),
    reason: z.string(),
    person_confirmed: z.literal(true),
  })).optional().describe("Exempts one attestation gap (e.g. a fee table with no single total line) instead of blocking - requires person_confirmed:true. Recorded in the audit and flagged in the result; never a silent pass."),
  // card_expense_rd event-block fields (account 410306 and others that open the Event
  // Name/Organizer/Date/Attendee block) - DOM names from form_rules/AppFrm-021.json and
  // submit_ai4sci_registration_er.py:41-58 (301306, 2026-10-07 session).
  event_name: z.string().optional().describe("card_expense_rd event block: org_name (e.g. conference/event name). English only."),
  event_type: z.string().optional().describe("card_expense_rd event block: dmex_se_cd code (e.g. '01')."),
  organizer: z.string().optional().describe("card_expense_rd event block: organizer_nm. English only."),
  event_start: z.string().optional().describe("card_expense_rd event block: edu_start_day (YYYY-MM-DD)."),
  event_end: z.string().optional().describe("card_expense_rd event block: edu_end_day (YYYY-MM-DD)."),
  notes: z.string().optional().describe("card_expense_rd: written to the form's 'notes' field (alongside p_reason/reason, which the form also calls Notes in some accounts)."),
  allow_card_er_save: z.boolean().optional().describe("card_expense_rd only: refused (CARD_ER_SAVE_REFUSED) unless ~/.config/ipk-browser-mcp/card-er-draft-authorizations.json holds a one-time authorization for THIS transaction - { \"<appr_no>\": { \"trseq\": \"<trseq>\", \"authorized_at\": \"<ISO>\", \"note\": \"...\" } }, matched on both appr_no and trseq, written by a person outside the tool. The tool consumes the entry before clicking (one entry = one attempt), then runs the form's own [Draft] link (mode1='draft' + Check_Form_Request + budget popup submit_form()) and reads document_view back: SUBMITTED_NOT_DRAFT / DRAFT_SAVED / DRAFT_NOT_CONFIRMED. The server may still file it for approval (doc 302098, 2026-10-23); the tool never retries or repossesses. Without an authorization: dry_run=true, review the screenshot, press [Draft] yourself."),
  draft_only: z.boolean().default(true).describe("Save as draft (true) or submit for approval (false). Defaults to true for safety. For card_expense_rd, draft_only=true is a no-save preview unless allow_card_er_save has a one-time authorization (see allow_card_er_save); draft_only=false is refused outright (CARD_ER_NO_SUBMIT)."),
  dry_run: z.boolean().default(false).optional().describe(
    "Preview only, for every wired form type - safe, never saves/drafts/submits anything. Runs the full pipeline " +
    "(param validation, org-policy, navigation, filling the form, field-rules checked against the live DOM) and " +
    "stops before the save click. Returns { dry_run, form, url, fields (serialized DOM), field_rule_result " +
    "(blocks/warnings - never causes a refusal under dry_run), warnings, screenshot }. For the domestic travel " +
    "report, dry_run also skips the REPORT_ALREADY_EXISTS refusal and reports existing_report_lengths instead, " +
    "since nothing is written either way."
  ),
  confirm_submit: z.boolean().default(false).describe("Must be true to actually submit for approval. Ignored when draft_only=true."),

  // Leave fields
  leave_type: z.string().optional().describe("Leave type: annual, compensatory, sick, paternity, etc."),
  start_date: z.string().optional().describe("Start date (YYYY-MM-DD)"),
  end_date: z.string().optional().describe("End date (YYYY-MM-DD)"),
  start_time: z.string().optional().describe("Start hour for hourly leave (e.g. '14')"),
  // Undeclared parameters are dropped before the handler sees them, so a travel request's
  // times were silently never written and the form answered "Check travel time."
  start_tm: z.string().optional().describe("travel_request departure time, HH:MM on the half hour (e.g. '08:00')"),
  bound_code: z.string().optional().describe("travel_request: '19' within metro (form hides province/city and forces working_code 197) or '20' out of metro (province_code, city_code, travel_type_code required; working_code hidden). Seoul sampling trips in this department are filed as '20' + Seoul/Seoul."),
  purpose_type: z.string().optional().describe("travel_request type of business travel: '1' conference, '2' presentation, '3' technical meeting, '4' training, '5' simple visit"),
  matrials: z.string().optional().describe("travel_request: 'Y' if research materials leave the institute (then a Public Disclosure Approval file is required), 'N' otherwise. The form defaults to 'Y'."),
  working_code: z.string().optional().describe("travel_request: '197' within 4 hours, '198' more than 4 hours"),
  province_code: z.string().optional().describe("travel_request province, e.g. '02' Seoul, '03' Gyeonggi-do"),
  city_code: z.string().optional().describe("travel_request city; the form fills this from province_code (Seoul is '192')"),
  travel_type_code: z.string().optional().describe("travel_request transport: '01' institute vehicle, '02' own vehicle, '03' other public transport"),
  end_tm: z.string().optional().describe("travel_request return time, HH:MM on the half hour (e.g. '16:00')"),
  attachment_slot: z.enum(["transport", "accommodation", "boarding", "etc", "verification", "poster", "general"]).optional().describe("travel_request / travel_settlement / overseas_travel: which attachment row the file goes in. Required when attachment_path is given on these forms. Approval emails for sampling trips go in 'verification'; receipts in 'transport'/'accommodation'; 'general' is the settlements' plain File Attachment row."),
  precedent: z.boolean().default(true).describe("travel_request: read the department's recent approved requests of this form before drafting and report where the draft departs from them. Never fills a value in; set false to skip the lookup."),
  budget_code_confirmed: z.boolean().optional().describe("travel_request: pass true to file against a budget_code that differs from the writer's recent approved requests (the tool refuses otherwise, since an offered code can still be an empty pot)."),
  precedent_keyword: z.string().optional().describe("travel_request: keyword to pick precedents by (e.g. 'RAPID'). Defaults to no keyword, i.e. the writer's most recent requests."),
  meals_served: z.string().optional().describe("travel_request, required with bound_code '20': 'N' if no meals are provided on the trip, otherwise the number of meals served (1-30). The form refuses to save without an answer."),
  car_type: z.string().optional().describe("travel_request, own vehicle (travel_type_code '02') only, required there: fuel kind - 'Gasoline', 'Diesel', 'LPG' or 'Electric'. Sets the form's per-km and daily rates."),
  own_car_pay: z.number().optional().describe("travel_request, own vehicle only: own-car amount claimed (KRW), when the person claims less than the form's rate x distance (e.g. 7057 against 1852 x 46 km = 8519). Omit to keep the form's amount. Read back after the form recalculates; refused if it does not hold (OWN_CAR_PAY_NOT_HELD)."),
  daily_pay: z.number().optional().describe("travel_request: daily allowance paid to the traveler (KRW), when the person claims less than the form's standard rate (e.g. 25000 against 30000). Omit to keep the form's own amount. Read back after the form recalculates; a capped or rewritten value is refused (DAILY_PAY_NOT_HELD)."),
  credit_card_no: z.string().optional().describe("travel_request: institute corporate card, 16 digits (e.g. '1234-5678-9012-3456'). Only the traveler's own card, as shown on their previous approved requests."),
  end_time: z.string().optional().describe("End hour for hourly leave (e.g. '17')"),
  purpose: z.string().optional().describe("Purpose/reason. English only - Korean text is refused before the form is touched."),
  destination: z.string().optional().describe("Destination. English only - Korean text is refused before the form is touched."),
  substitute_name: z.string().optional().describe("Substitute person name"),

  // Expense fields
  amount: z.number().optional().describe("Total amount in KRW"),
  participants: z.string().optional().describe("Participants for meal expense. English only - Korean text is refused before the form is touched."),
  venue: z.string().optional().describe("Venue for expense. English only - Korean text is refused before the form is touched."),
  budget_code: z.string().optional().describe("Budget code (required for expense/working/travel_request forms). Use the active fiscal year code, e.g. NN2612-0001. For card_expense_rd, selects the budget pot in the mker form's own select (it otherwise defaults to the first option); refused if not among the options offered."),
  attachment_path: z.string().optional().describe("Path to attachment file"),

  // Working fields (AppFrm-074, weekend/holiday overtime)
  work_date: z.string().optional().describe("expense: date of purchase (YYYY-MM-DD)"),
  rows: z.array(z.object({
    date: z.string().describe("YYYY-MM-DD"), hours: z.number().describe("1-12, whole hours"),
  })).optional().describe("working: one row per weekend/holiday work date, {date, hours}. hours must be 1-12 (the form's own select only offers whole hours in that range); total hours per ISO week must not exceed 12. A weekday date warns (no public-holiday calendar to tell a holiday weekday from an ordinary one) but is not refused."),
  reason: z.string().optional().describe("Reason for work/travel. English only - Korean text is refused before the form is touched. working: min 20 chars."),
  details: z.string().optional().describe("Details. English only - Korean text is refused before the form is touched."),
  budget_type: z.string().optional().describe("expense/travel_request budget type: 01=General, 02=R&D"),

  // Travel fields (domestic report, written onto the approved AppFrm-023 request)
  title: z.string().optional().describe("travel_request subject (the form prepends '[Request] '; default 'Business Travel Request'), and standalone report (AppFrm-076) subject. Not used by the domestic/overseas report (both write onto the approved request and have no subject field)."),
  organization: z.string().optional().describe("Organization/institution"),
  attendees: z.string().optional().describe("Attendees"),
  schedule: z.string().optional().describe("Schedule details"),
  request_doc_id: z.string().optional().describe("travel: doc_id of the already-approved travel request this reports on. Auto-looked-up from this person's own approved AppFrm-023 (domestic)/AppFrm-022 (overseas) documents (optionally narrowed by keyword) when omitted and exactly one match exists; refused (not guessed) when 0 or >1 match."),
  request_keyword: z.string().optional().describe("travel: keyword to narrow the request_doc_id auto-lookup (e.g. 'RAPID'), passed to document_list.php's own search."),
  report_kind: z.enum(["domestic", "overseas", "standalone"]).optional().describe("travel: 'domestic' (default) writes onto the approved AppFrm-023 request at travel_report_write.php. 'overseas' writes onto the approved AppFrm-022 request at the SAME endpoint, without &approve_type (the URL the AppFrm-026 settlement's own JS opens). The request's real form code is always resolved against the groupware itself (never guessed from this param) - a mismatch between an explicit report_kind and that resolved code is refused (REPORT_KIND_MISMATCH), and a request that resolves to neither AppFrm-023 nor AppFrm-022 is refused (REQUEST_FORM_CODE_UNRESOLVED). The report page itself is refused with PERMISSION_DENIED if it shows a permission-deny dialog on load, or REPORT_PAGE_UNAVAILABLE if it loads but lacks the expected fields/Check_Form/URL (its field set for the overseas case is not fully confirmed against the domestic one). 'standalone' uses the separate AppFrm-076 form instead, only when explicitly asked. Auto-detected as 'domestic' or 'overseas' from the resolved request's real form code; 'standalone' is never auto-detected."),
  persons_met: z.string().optional().describe("travel (domestic report): who was met / contact info for this trip - the counterparty, never this person's own name. Left blank (with a warning) if omitted."),
  overwrite_report: z.boolean().optional().describe("travel (domestic report): the linked request already has a report written (its content fields are non-empty) - pass true to replace it. Refused otherwise (REPORT_ALREADY_EXISTS) rather than silently overwriting."),

  // Budget transfer fields
  from_budget_code: z.string().optional().describe("Source budget code to transfer FROM"),
  to_budget_code: z.string().optional().describe("Destination budget code to transfer TO"),
  transfer_amount: z.number().optional().describe("Amount to transfer in KRW"),
  transfer_type: z.enum(["rnd", "general"]).default("rnd").describe("Budget transfer type: rnd (R&D, AppFrm-039) or general (AppFrm-053)"),

  // Card expense fields (AppFrm-020)
  item_date: z.string().optional().describe("Date of purchase (YYYY-MM-DD)"),
  item_account_code: z.string().optional().describe("Account code: 420421=Team activities, 420420=External meeting, 420374=Commission, 420375=Registration"),
  item_description: z.string().optional().describe("Expense description (e.g. 'Team activities'). English only - Korean text is refused before the form is touched."),
  item_vendor: z.string().optional().describe("Vendor/store name. English only - Korean text is refused before the form is touched."),
  item_control_no: z.string().optional().describe("Card receipt control number"),
  purpose_minutes: z.string().optional().describe("Meeting purpose and minutes"),
  meeting_begin: z.string().optional().describe("card_expense_rd meeting accounts (e.g. Team Activities 412107): meeting start, 'YYYY-MM-DD HH:MM'. Required with every meeting account."),
  meeting_end: z.string().optional().describe("card_expense_rd meeting accounts (e.g. Team Activities 412107): meeting end, 'YYYY-MM-DD HH:MM'. Required with every meeting account."),
  overtime_begin: z.string().optional().describe("card_expense_rd Overtime Meals account (412103): overtime start, 'YYYY-MM-DD HH:MM'. Required with the 412103 account."),
  overtime_end: z.string().optional().describe("card_expense_rd Overtime Meals account (412103): overtime end, 'YYYY-MM-DD HH:MM'. Required with the 412103 account."),
  overtime_purpose: z.string().optional().describe("card_expense_rd Overtime Meals account (412103): purpose of the overtime (English). Required with the 412103 account."),

  // Travel settlement fields (AppFrm-054)
  province: z.string().optional().describe("Province select value for AJAX cascade"),
  city: z.string().optional().describe("City select value for AJAX cascade"),
  transport_mode: z.string().optional().describe("Transport mode: 'Other Public Transporation', 'Own Vehicle - Gasoline', 'Own Vehicle - Diesel'"),
  budget_control_no: z.string().optional().describe("Budget control number (BC-XXXX-XXXX)"),
  purpose_category: z.string().optional().describe("Purpose category for travel settlement"),
  daily_expense: z.number().optional().describe("Daily expense amount in KRW"),
  transport_fee: z.number().optional().describe("Transport fee in KRW"),
  accommodation: z.number().optional().describe("Accommodation fee in KRW"),
  food_expense: z.number().optional().describe("Food expense in KRW"),
  approved_doc_ref: z.string().optional().describe("The approved travel request (AppFrm-023) this settlement settles. A numeric doc_id is used directly; anything else (omitted, or an ARL-... document number) triggers auto-lookup among this person's own approved AppFrm-023 requests, refused if that matches zero or more than one."),
  oil_price: z.number().optional().describe("Oil price per liter (own vehicle)"),
  distance_km: z.number().optional().describe("Distance in km (own vehicle)"),
  toll_fee: z.number().optional().describe("Toll fee in KRW (own vehicle)"),

  // Leave return fields (AppFrm-028)
  original_leave_doc: z.string().optional().describe("Document number of original leave (e.g. ARL-260121-02)"),
  return_days: z.number().optional().describe("Number of days to return"),
  return_hours: z.number().optional().describe("Number of hours to return"),
  description: z.string().optional().describe("Reason for leave return. English only - Korean text is refused before the form is touched."),

  // Seminar fields (AppFrm-043)
  disclosure_purpose: z.string().optional().describe("Why the material is being disclosed"),
  disclosure_date: z.string().optional().describe("Date of seminar/event (YYYY-MM-DD)"),
  material_description: z.string().optional().describe("Material filename and size"),
  conference_or_journal: z.string().optional().describe("Name of conference or journal"),
  patent_filed: z.enum(["Y", "N", ""]).optional().describe("Q1: Patent filed?"),
  patent_planned: z.enum(["Y", "N", ""]).optional().describe("Q2: Patent planned within a year?"),
  material_published: z.enum(["Y", "N", ""]).optional().describe("Q3: Material published?"),
  collaborator_approval: z.enum(["Y", ""]).optional().describe("Q4: Collaborator approval obtained?"),
  contains_confidential: z.enum(["N", ""]).optional().describe("Q5: Contains IPK confidential info?"),

  // Overseas travel settlement fields (AppFrm-026) - the overseas travel REQUEST is a
  // different form, AppFrm-022, not wired as its own form_type (see FORM_NAV_CONFIG.travel).
  country: z.string().optional().describe("Destination country and city"),
  conference_name: z.string().optional().describe("Conference or organization name"),
  travel_start: z.string().optional().describe("Departure date (YYYY-MM-DD)"),
  travel_end: z.string().optional().describe("Return date (YYYY-MM-DD)"),
  payment_date: z.string().optional().describe("Settlement payment date (YYYY-MM-DD)"),
  schedule_rows: z.array(z.object({
    from: z.string(), to: z.string(), schedule: z.string(), transportation: z.string(),
  })).optional().describe("Daily itinerary rows"),
  daily_expense_budget: z.number().optional().describe("Daily allowance budget (KRW)"),
  daily_expense_cash: z.number().optional().describe("Daily allowance cash amount (KRW)"),
  food_expense_budget: z.number().optional().describe("Food expense budget (KRW)"),
  food_expense_cash: z.number().optional().describe("Food expense cash amount (KRW)"),
  transport_fee_budget: z.number().optional().describe("Transport fee budget (KRW)"),
  transport_fee_corp_card: z.number().optional().describe("Transport fee paid by corp card (KRW)"),
  accommodation_budget: z.number().optional().describe("Accommodation budget (KRW)"),
  accommodation_corp_card: z.number().optional().describe("Accommodation paid by corp card (KRW)"),
  settle_amount: z.number().optional().describe("Total settlement amount (KRW)"),
  reimbursement: z.number().optional().describe("Amount to reimburse traveler (KRW)"),
  corp_card_no: z.string().optional().describe("Corporate card number (XXXX-XXXX-XXXX-XXXX)"),
};

export const ipkSubmitFormDescription =
  "Submit a form in IPK groupware. All 11 form types are fully implemented: " +
  "leave (휴가/AppFrm-073), expense (경비/AppFrm-020), working (휴일근무/AppFrm-074), travel (출장보고 - domestic/overseas on the approved request AppFrm-023/AppFrm-022, standalone AppFrm-076), travel_request (출장신청/AppFrm-023), budget_transfer (예산전용/AppFrm-039), " +
  "card_expense (카드경비/AppFrm-020), travel_settlement (출장정산/AppFrm-054), leave_return (대체휴일반납/AppFrm-028), seminar (세미나공시/AppFrm-043), overseas_travel (해외출장정산/AppFrm-026, the overseas settlement). " +
  "By default saves as draft (draft_only=true); a draft is reported only after it is found in the Drafts list (SUBMITTED_NOT_DRAFT / DRAFT_NOT_CONFIRMED otherwise). " +
  "card_expense_rd (AppFrm-021, mker=Y) is never submitted by this tool, and is saved only through a one-time per-transaction authorization. " +
  "draft_only=true returns a no-save preview that fills and checks the form with the form's own validation; " +
  "draft_only=false is refused outright (CARD_ER_NO_SUBMIT), regardless of confirm_submit/IPK_ALLOW_SUBMIT. " +
  "allow_card_er_save=true runs the form's own [Draft] link only when ~/.config/ipk-browser-mcp/card-er-draft-authorizations.json has an entry for this appr_no+trseq (consumed before the click), and reports SUBMITTED_NOT_DRAFT if the server filed it anyway (as it did with doc 302098 on 2026-10-23); otherwise CARD_ER_SAVE_REFUSED and the person presses [Draft]/[Request] themselves. " +
  "dry_run=true is safe to use on any wired form type (leave, working, travel_request, travel [domestic/overseas], travel_settlement, budget_transfer, expense, card_expense, card_expense_rd): it fills and checks the form exactly as a real call would, then stops before any save/draft/submit action - never creates, modifies or overwrites a document. " +
  "NO_FINAL_SUBMIT: draft_only=false is refused unless confirm_submit=true AND env IPK_ALLOW_SUBMIT=1 (and for card_expense_rd it is refused outright regardless, CARD_ER_NO_SUBMIT). " +
  "Even unlocked, this tool still only saves a draft and " +
  "returns a no_final_submit note with the click path - it never performs the final approval-request click itself. " +
  "For budget_transfer, use transfer_type='rnd' (AppFrm-039, default) or transfer_type='general' (AppFrm-053). " +
  "Required params per form_type: " +
  "leave: leave_type, start_date, end_date; " +
  "expense: budget_code, amount, reason; " +
  "working: reason, rows ([{date, hours}], weekend/holiday overtime - AppFrm-074, hours 1-12, weekly total <=12); " +
  "travel: purpose, start_date, end_date (domestic default - writes onto the approved AppFrm-023 request at travel_report_write.php; request_doc_id auto-looked-up if omitted, auto-detecting domestic/overseas from the request's REAL form code, verified against the groupware; reports with purpose/agenda/result under 100 chars are refused for BOTH domestic and overseas [report_kind='overseas', writes onto the approved AppFrm-022 request at the same endpoint] - travel_report_write.php's own Check_Form() enforces this regardless of which request it's attached to; the 0-night/1-night refusal is domestic-only and is NOT applied to overseas; pass report_kind='standalone' for the separate AppFrm-076 form instead, which also needs title/destination, only when explicitly asked); " +
  "travel_request: budget_code, title, destination, start_date, end_date; " +
  "budget_transfer: from_account, to_account, amount, reason; " +
  "card_expense: budget_code, amount, reason; " +
  "travel_settlement: budget_code, title, destination, start_date, end_date; " +
  "leave_return: leave_type, start_date, end_date; " +
  "seminar: title, date, location; " +
  "overseas_travel: budget_code, title, destination, start_date, end_date, purpose. " +
  "Error recovery: NOT_LOGGED_IN→call ipk_login first; FRAME_NOT_FOUND→call ipk_navigate first; " +
  "CONFIRMATION_REQUIRED→set draft_only=true for safe draft mode; POLICY_VIOLATION/FORM_RULE_VIOLATION→read the violations list, nothing was written; SESSION_EXPIRING→re-login.";

/** Per-form navigation configuration for forms that need custom URL construction. */
interface FormNavConfig {
  /** If set, navigate to this URL directly (interpolated with params). */
  customUrl?: (params: Record<string, any>, config: Config) => string;
  /** Selector to wait for after navigation (default: "form input, form select"). */
  waitSelector?: string;
  /** Post-navigation wait in ms (default: 2000). */
  waitMs?: number;
  /** Pre-navigate validation: an error message, a structured refusal, or null. Runs before beforeNavigate. */
  validate?: (params: Record<string, any>) => string | { code: string; message: string; violations?: unknown } | null;
  /** Work that must happen before the form is opened (it may navigate the page). May return a refusal. */
  beforeNavigate?: (page: any, params: Record<string, any>, config: Config, sessionManager: SessionManager) => Promise<void | { code: string; message: string; violations?: unknown }>;
  /** H2/L2 (code review 2026-11-09): watch for a permission-deny dialog during customUrl
   *  navigation and surface it as PERMISSION_DENIED instead of letting it interrupt the
   *  navigation silently. Opt-in per form (only "travel" needs it today) rather than
   *  branching on the form_type string directly, which lint-invariants' no-form-type-
   *  branches rule bans in this file. */
  listenForPermissionDialog?: boolean;
}

/** The settlement forms share the request form's attachment rows; same rule, same refusal shape. */
function attachmentSlotRefusal(params: Record<string, any>) {
  const v = checkAttachmentSlot(params);
  if (v.length === 0) return null;
  for (const x of v) audit({ action: "refusal", code: x.code, field: x.fields.join(","), ok: false });
  return { code: "FORM_RULE_VIOLATION", message: v.map((x) => `[${x.code}] ${x.message}`).join("\n"), violations: v };
}

/** Precedent read for a call, keyed on its params so caller input and handler state never mix. */
const PRECEDENT_FOR = new WeakMap<Record<string, any>, PrecedentSet>();

/** Which page submitTravel's domestic/overseas/standalone branch navigates to, resolved
 *  during beforeNavigate (async - the request_doc_id auto-lookup is a network call) and
 *  read back by customUrl/waitSelector, same WeakMap-keyed-on-params pattern as
 *  PRECEDENT_FOR. */
const TRAVEL_REPORT_ROUTE = new WeakMap<Record<string, any>, { kind: "domestic" | "overseas" | "standalone"; requestDocId: string }>();

/** Which approved AppFrm-023 request submitTravelSettlement's customUrl opens the AppFrm-054
 *  write page against (resolved in beforeNavigate - explicit numeric approved_doc_ref, or an
 *  async auto-lookup), same WeakMap-keyed-on-params pattern as TRAVEL_REPORT_ROUTE. */
const TRAVEL_SETTLEMENT_ROUTE = new WeakMap<Record<string, any>, { requestDocId: string }>();

/**
 * Network: this person's own approved AppFrm-023 travel requests (type=approved - own docs
 * only, per CLAUDE.md's ER search table) matching an optional keyword. Unlike
 * findOwnApprovedTravelRequest (travel-report.ts), there is no "already has a report" filter -
 * a settlement has no such concept - so this refuses outright on anything but exactly one match.
 */
async function findApprovedTravelRequestForSettlement(
  page: any,
  opts: { baseUrl: string; keyword?: string }
): Promise<{ docId: string } | { error: string; candidates: number }> {
  const keyword = (opts.keyword ?? "").trim();
  if (!keyword) {
    // An unfiltered list is never auto-picked from, even when it happens to resolve to one
    // match - the match would be an accident of recency, not of this request (M1).
    return {
      error: "no keyword to narrow the auto-lookup (request_keyword/title/destination were all empty) - refusing to auto-pick from an unfiltered list of approved requests",
      candidates: 0,
    };
  }
  const origin = new URL(opts.baseUrl).origin;
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const e = new Date();
  const s = new Date(e.getTime() - 365 * 86400000);
  const listUrl =
    `${origin}/Document/document_list.php?type=approved&s_date=${ymd(s)}&e_date=${ymd(e)}` +
    `&keyword=${encodeURIComponent(keyword)}&writer=Y&title=Y&contents=Y&attachment=Y`;
  await page.goto(listUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(1500);
  const anchors: string[] = await page.mainFrame().$$eval("a", (as: any[]) => as.map((a: any) => `${a.getAttribute("href") || ""} ${a.getAttribute("onclick") || ""}`));
  // A second page of results means the keyword did not narrow enough for an auto-pick to be
  // trustworthy - refuse rather than silently reading only what fit on page 1. The
  // groupware's own pager is start_page=N (dev/baseline_gate.py:138's _fetch_domestic_report_texts),
  // not page=N - matched explicitly so "start_page=2" isn't missed by \bpage=2\b's word
  // boundary (the "_" before "page" is itself a word character, so it never matches there).
  if (anchors.some((a) => /\bstart_page=2\b|\bpage=2\b|go_page\(\s*2\s*\)|fn_page\(\s*2\s*\)/i.test(a))) {
    return {
      error: "the approved-request list has more than one page of results for this keyword - narrow request_keyword/title/destination so every match fits on page 1",
      candidates: -1,
    };
  }
  const hrefs = anchors.map((a) => a.split(" ")[0]).filter((h) => h.includes("doc_id="));
  const relevantHrefs = hrefs.filter((h) => /approve_type=AppFrm-023\b/.test(h));
  const docIds = [...new Set(relevantHrefs.map((h) => (h.match(/doc_id=(\d+)/) ?? [])[1]).filter((id): id is string => !!id))];
  if (docIds.length === 0) {
    return { error: "no approved travel request (AppFrm-023) found for this person in the lookup window", candidates: 0 };
  }
  if (docIds.length > 1) {
    return { error: `${docIds.length} approved travel requests matched - pass approved_doc_ref explicitly to pick one`, candidates: docIds.length };
  }
  return { docId: docIds[0] };
}

/**
 * H1: approved_doc_ref that is not numeric (a document number like "ARL-260901-03") must
 * not be discarded into a keyword search over title/destination - a document number
 * search, matched exactly against the list's Doc Number column, is the only way to be sure
 * it links the right trip rather than merely a plausible one.
 */
async function findApprovedTravelRequestByDocNumber(
  page: any,
  opts: { baseUrl: string; docNumber: string }
): Promise<{ docId: string } | { error: string; candidates: number }> {
  const wanted = opts.docNumber.trim();
  const origin = new URL(opts.baseUrl).origin;
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const e = new Date();
  const s = new Date(e.getTime() - 365 * 86400000);
  const listUrl =
    `${origin}/Document/document_list.php?type=approved&s_date=${ymd(s)}&e_date=${ymd(e)}` +
    // doc_no=Y enables the list's document-number search scope alongside the keyword's
    // existing writer/title/contents/attachment scopes (see fetchTravelRequestPrecedents).
    `&keyword=${encodeURIComponent(wanted)}&writer=Y&title=Y&contents=Y&attachment=Y&doc_no=Y`;
  await page.goto(listUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(1500);
  const rows: { href: string; docId: string; docNo: string }[] = await page.mainFrame().$$eval(
    "tr",
    (trs: any[]) =>
      trs
        .map((r: any) => {
          const a = r.querySelector("a[href*='doc_id=']");
          if (!a) return null;
          const href = a.getAttribute("href") || "";
          const m = href.match(/doc_id=(\d+)/);
          const cells = Array.from(r.querySelectorAll("td")).map((td: any) => (td.innerText || "").replace(/\s+/g, " ").trim());
          // Columns on document_list.php: doc no, subject, department, writer, status, date.
          return { href, docId: m ? m[1] : "", docNo: cells[0] ?? "" };
        })
        .filter(Boolean)
  );
  const matches = rows.filter((r) => r.docId && /approve_type=AppFrm-023\b/.test(r.href) && r.docNo.trim() === wanted);
  const docIds = [...new Set(matches.map((r) => r.docId))];
  if (docIds.length === 0) {
    return { error: `no approved travel request (AppFrm-023) with document number '${wanted}' found for this person`, candidates: 0 };
  }
  if (docIds.length > 1) {
    return { error: `${docIds.length} approved travel requests matched document number '${wanted}' exactly - pass the numeric doc_id instead`, candidates: docIds.length };
  }
  return { docId: docIds[0] };
}

/**
 * H3 (code review 2026-11-09): resolves the REAL approve_type of a travel request
 * doc_id that was passed explicitly (request_doc_id) - never guessed from report_kind.
 * Reads it off this person's own approved-documents list (same unfiltered type=approved
 * list + selector findOwnApprovedTravelRequest uses), which embeds approve_type in its
 * own links - real groupware data, not an assumption. Only AppFrm-023 (domestic) or
 * AppFrm-022 (overseas) are valid results; anything else is refused, never guessed at.
 */
async function resolveTravelRequestFormCode(
  page: any,
  opts: { baseUrl: string; docId: string; sinceDays?: number }
): Promise<{ formCode: "AppFrm-023" | "AppFrm-022" } | { error: string }> {
  const origin = new URL(opts.baseUrl).origin;
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const e = new Date();
  const s = new Date(e.getTime() - (opts.sinceDays ?? 365) * 86400000);
  const listUrl =
    `${origin}/Document/document_list.php?type=approved&s_date=${ymd(s)}&e_date=${ymd(e)}` +
    `&keyword=&writer=Y&title=Y&contents=Y&attachment=Y`;
  await page.goto(listUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(1500);
  const hrefs: string[] = await page.mainFrame().$$eval("a[href*='doc_id=']", (as: any[]) => as.map((a: any) => a.getAttribute("href") || ""));
  const own = hrefs.find((h) => new RegExp(`\\bdoc_id=${opts.docId}\\b`).test(h));
  let code = own ? normalizeFormCode(own) : undefined;
  if (!code) {
    // Not in the list window (e.g. older than sinceDays) - fall back to the document's
    // own view page, which carries its approve_type in its own links. M-4 (code review
    // 2026-11-09): the view page can link to OTHER documents too (related
    // requests/settlements) - the code must be read from the specific anchor whose href
    // contains THIS doc_id, never just the first approve_type found on the page.
    await page.goto(`${origin}/Document/document_view.php?doc_id=${encodeURIComponent(opts.docId)}&pop_view=y`, {
      waitUntil: "domcontentloaded", timeout: 30000,
    }).catch(() => undefined);
    await page.waitForTimeout(1000);
    const viewHrefs: string[] = await page.mainFrame().$$eval("a[href*='doc_id=']", (as: any[]) => as.map((a: any) => a.getAttribute("href") || "")).catch(() => [] as string[]);
    const selfHref = viewHrefs.find((h) => new RegExp(`\\bdoc_id=${opts.docId}\\b`).test(h));
    code = selfHref ? normalizeFormCode(selfHref) : undefined;
  }
  if (!code) {
    return { error: `could not resolve the approve_type (form code) of request ${opts.docId} from either the approved-documents list or its own view page - nothing was written` };
  }
  if (code !== "AppFrm-023" && code !== "AppFrm-022") {
    return { error: `request ${opts.docId} resolves to ${code}, not AppFrm-023 (domestic) or AppFrm-022 (overseas) - refusing to write a travel report onto it` };
  }
  return { formCode: code };
}

/** Navigation overrides for forms that cannot use the standard navigateToForm path. */
const FORM_NAV_CONFIG: Partial<Record<string, FormNavConfig>> = {
  travel: {
    listenForPermissionDialog: true,
    // Resolves request_doc_id (explicit or auto-looked-up) and the domestic/overseas/
    // standalone route before any page is loaded, same reasoning as travel_request's
    // precedent lookup below: this needs the network, so it can't be the sync `validate`
    // hook. 'standalone' is only ever explicit (report_kind param) - it is never what
    // the auto-lookup resolves to, since a matched request is always AppFrm-023 or
    // AppFrm-022 (see pickApprovedTravelRequest). The resolved formCode is ALWAYS real
    // groupware data (either from the auto-lookup's own href, or from
    // resolveTravelRequestFormCode for an explicit request_doc_id) - never guessed from
    // report_kind, which is checked against it instead (REPORT_KIND_MISMATCH).
    beforeNavigate: async (page, params, config) => {
      let docId = params.request_doc_id ? String(params.request_doc_id) : undefined;
      // Re-review (2026-11-09): docId is interpolated straight into a RegExp
      // (resolveTravelRequestFormCode's \bdoc_id=${docId}\b) and a URL - anything but a
      // plain digit string is a regex/URL-injection surface, not a valid doc_id.
      if (docId !== undefined && !/^\d+$/.test(docId)) {
        audit({ action: "refusal", code: "INVALID_REQUEST_DOC_ID", field: "request_doc_id", ok: false });
        return {
          code: "INVALID_REQUEST_DOC_ID",
          message: `request_doc_id must be a plain numeric doc_id (got '${docId}') - nothing was written.`,
        };
      }
      let formCode: "AppFrm-023" | "AppFrm-022";

      if (!docId) {
        const found = await findOwnApprovedTravelRequest(page, {
          baseUrl: config.baseUrl,
          keyword: params.request_keyword || params.title || params.destination,
        });
        if ("error" in found) {
          audit({ action: "refusal", code: "TRAVEL_REQUEST_NOT_FOUND", field: "request_doc_id", ok: false });
          return {
            code: "TRAVEL_REQUEST_NOT_FOUND",
            message: `${found.error}. Pass request_doc_id explicitly (the approved AppFrm-023/AppFrm-022 document this reports on).`,
          };
        }
        docId = found.docId;
        formCode = found.formCode; // already real - read off the list's own link, not guessed
      } else {
        const resolved = await resolveTravelRequestFormCode(page, { baseUrl: config.baseUrl, docId });
        if ("error" in resolved) {
          audit({ action: "refusal", code: "REQUEST_FORM_CODE_UNRESOLVED", field: "request_doc_id", ok: false });
          return { code: "REQUEST_FORM_CODE_UNRESOLVED", message: resolved.error };
        }
        formCode = resolved.formCode;
      }

      const resolvedKind: "domestic" | "overseas" = formCode === "AppFrm-022" ? "overseas" : "domestic";
      // report_kind, when given as 'domestic'/'overseas', is a claim about the request's
      // real form code - checked against resolvedKind rather than trusted (M1/H3): the
      // caller does not get to silently relabel what the groupware itself says this is.
      if ((params.report_kind === "domestic" || params.report_kind === "overseas") && params.report_kind !== resolvedKind) {
        audit({ action: "refusal", code: "REPORT_KIND_MISMATCH", field: "report_kind", ok: false });
        return {
          code: "REPORT_KIND_MISMATCH",
          message: `report_kind '${params.report_kind}' was given, but request ${docId} resolves to ${formCode} (${resolvedKind}). Pass report_kind='${resolvedKind}' or omit it.`,
        };
      }

      const kind: "domestic" | "overseas" | "standalone" = params.report_kind === "standalone" ? "standalone" : resolvedKind;

      // M1: the day-trip rule (org-policy.ts NO_REPORT_FOR_DAY_TRIP) only has an
      // established basis for domestic reports. The pre-navigation org-policy check
      // cannot know this route's resolved kind (it runs before any network call), so it
      // only fires when report_kind was explicitly 'domestic'. For every other case
      // (omitted and auto-/explicitly-resolved to domestic, or explicit 'overseas'), the
      // same rule is re-checked HERE, now that 'kind' is real - before any page is
      // touched for the report itself.
      if (kind === "domestic" && params.start_date && params.end_date) {
        const nights = Math.round((new Date(String(params.end_date)).getTime() - new Date(String(params.start_date)).getTime()) / 86400000);
        if (!Number.isNaN(nights) && nights < 2) {
          audit({ action: "refusal", code: "NO_REPORT_FOR_DAY_TRIP", field: "start_date,end_date", ok: false });
          return {
            code: "POLICY_VIOLATION",
            message:
              `[NO_REPORT_FOR_DAY_TRIP] start_date/end_date span ${nights} night(s); a domestic travel report is only filed for 2 nights ` +
              `(2박3일) or more - a same-day or 1-night trip does not get one. Nothing was written to the form.`,
          };
        }
      }

      TRAVEL_REPORT_ROUTE.set(params, { kind, requestDocId: docId });
    },
    customUrl: (params, config) => {
      const route = TRAVEL_REPORT_ROUTE.get(params);
      const origin = new URL(config.baseUrl).origin;
      if (route?.kind === "domestic") {
        return `${origin}/Document/travel_report_write.php?doc_id=${encodeURIComponent(route.requestDocId)}&approve_type=AppFrm-023&pop=Y`;
      }
      if (route?.kind === "overseas") {
        // Exactly the URL AppFrm-026's own JS opens (check_travle_report_op, live-read
        // 2026-11-03..09): same endpoint as the domestic report, but no &approve_type.
        return `${origin}/Document/travel_report_write.php?doc_id=${encodeURIComponent(route.requestDocId)}&pop=Y`;
      }
      // standalone (AppFrm-076): same URL the page's own #pdoc_id change handler
      // navigates to (live-read 2026-10-27) - opening it directly means pdoc_id is
      // already selected on load, instead of triggering that handler's reload mid-fill
      // (see submitStandaloneTravelReport's read-only check).
      return `${origin}/Document/document_write.php?approve_type=AppFrm-076&pdoc_id=${encodeURIComponent(route?.requestDocId ?? "")}`;
    },
    waitSelector: 'input[name="report_date"], input[name="subject"]',
    waitMs: 2000,
  },
  travel_request: {
    // Combinations the form itself would undo (src/forms/travel-request.ts), refused
    // before any page is loaded so the caller learns all of them at once.
    validate: (params) => {
      const v = checkTravelRequestParams(params);
      if (v.length === 0) return null;
      for (const x of v) audit({ action: "refusal", code: x.code, field: x.fields.join(","), ok: false });
      return { code: "FORM_RULE_VIOLATION", message: v.map((x) => `[${x.code}] ${x.message}`).join("\n"), violations: v };
    },
    // Precedent is read before the form is opened: the lookup navigates the page, and
    // the form would be lost. It is advisory only (see src/precedent/fetch.ts).
    beforeNavigate: async (page, params, config, sessionManager) => {
      if (params.precedent === false) return;
      const set = await fetchTravelRequestPrecedents(page, {
        baseUrl: config.baseUrl,
        formCode: "AppFrm-023",
        keyword: params.precedent_keyword,
        writer: sessionManager.getUserInfo()?.name,
        n: 3,
      });
      PRECEDENT_FOR.set(params, set);
      audit({ action: "precedent", field: "travel_request", value: String(set.docs.length), ok: !set.error });

      // The budget pot is the one field precedent may stop a draft on: doc 299953 was
      // filed against a pot with no balance while the writer's own last requests all
      // used the carry-over code. Precedent does not pick the code - it asks.
      const practice = set.profile.stable.budget_code;
      if (practice && params.budget_code && practice.value !== String(params.budget_code) && params.budget_code_confirmed !== true) {
        audit({ action: "refusal", code: "BUDGET_DIFFERS_FROM_PRACTICE", field: "budget_code", value: String(params.budget_code), label: practice.value, ok: false });
        return {
          code: "BUDGET_DIFFERS_FROM_PRACTICE",
          message:
            `budget_code '${params.budget_code}' differs from the code on all ${practice.n} recent approved requests ` +
            `(${set.docs.map((d) => d.docNo).join(", ")}): '${practice.value}'. A pot can be empty while its code is still ` +
            `offered. Confirm which pot has balance, then resubmit with budget_code_confirmed: true, or use '${practice.value}'.`,
        };
      }
    },
  },
  travel_settlement: {
    validate: (params) => attachmentSlotRefusal(params),
    // AppFrm-054 opened bare exposes almost no fields (live-read 2026-10-27) - start_date,
    // budget_control_no etc. only appear once a parent AppFrm-023 request is linked via
    // p_doc_id on the write URL. Resolve which request that is before any page is loaded,
    // same reasoning as travel_request's precedent lookup and the `travel` route above.
    beforeNavigate: async (page, params, config) => {
      let docId = params.approved_doc_ref ? String(params.approved_doc_ref) : undefined;
      // A non-numeric ref (e.g. "ARL-260901-03") is a document number, not a doc_id - it is
      // looked up by exact match on the list's Doc Number column (findApprovedTravelRequestByDocNumber,
      // H1), never folded into the title/destination keyword search where it could link the
      // wrong trip.
      const docNumberRef = docId && !/^\d+$/.test(docId) ? docId : undefined;
      if (docNumberRef) docId = undefined;

      if (!docId && docNumberRef) {
        const found = await findApprovedTravelRequestByDocNumber(page, { baseUrl: config.baseUrl, docNumber: docNumberRef });
        if ("error" in found) {
          audit({ action: "refusal", code: "PARENT_DOC_REQUIRED", field: "approved_doc_ref", ok: false });
          return {
            code: "PARENT_DOC_REQUIRED",
            message:
              `${found.error}. travel_settlement needs the approved travel request it settles - pass approved_doc_ref ` +
              "(the request's numeric doc_id is preferred; its exact document number also works when it resolves to exactly one match).",
          };
        }
        docId = found.docId;
      } else if (!docId) {
        const found = await findApprovedTravelRequestForSettlement(page, {
          baseUrl: config.baseUrl,
          keyword: params.request_keyword || params.title || params.destination,
        });
        if ("error" in found) {
          audit({ action: "refusal", code: "PARENT_DOC_REQUIRED", field: "approved_doc_ref", ok: false });
          return {
            code: "PARENT_DOC_REQUIRED",
            message:
              `${found.error}. travel_settlement needs the approved travel request it settles - pass approved_doc_ref ` +
              "(the request's numeric doc_id is preferred; a document number also works when it resolves to exactly one match).",
          };
        }
        docId = found.docId;
      }
      TRAVEL_SETTLEMENT_ROUTE.set(params, { requestDocId: docId });
    },
    customUrl: (params, config) => {
      const route = TRAVEL_SETTLEMENT_ROUTE.get(params);
      const origin = new URL(config.baseUrl).origin;
      return `${origin}/Document/document_write.php?approve_type=AppFrm-054&p_doc_id=${encodeURIComponent(route?.requestDocId ?? "")}`;
    },
    waitSelector: 'input[name="subject"]',
    waitMs: 2000,
  },
  overseas_travel: { validate: (params) => attachmentSlotRefusal(params) },
  card_expense_rd: {
    validate: (params) =>
      !params.trseq || !params.appr_no
        ? "card_expense_rd requires trseq and appr_no (from corporation_card_list.php Make ER link)."
        : null,
    customUrl: (params, config) =>
      `${config.baseUrl}/Document/document_write.php?approve_type=AppFrm-021&mker=Y&trseq=${encodeURIComponent(params.trseq)}&appr_no=${encodeURIComponent(params.appr_no)}`,
    waitSelector: 'input[name="subject"]',
    waitMs: 2000,
  },
  budget_transfer: {
    customUrl: (params, config) => {
      const btCode = BUDGET_TRANSFER_CODES[params.transfer_type || "rnd"] || BUDGET_TRANSFER_CODES.rnd;
      return `${config.baseUrl}/Document/document_write.php?approve_type=${btCode}`;
    },
    waitSelector: "form input, form select",
    waitMs: 1500,
  },
};

/** Per-form submit handlers. Looked up by formType — no switch/if needed. */
/**
 * NO_FINAL_SUBMIT (src/policy/org-policy.ts): when the person asked for an actual
 * submission (draft_only=false) but the form was saved as a draft anyway because the MCP
 * never performs the final approval-request click itself, say so and give the click path
 * instead of letting a plain "draft saved" message read as success-as-requested.
 */
export function noFinalSubmitNote(result: any, requestedSubmit: boolean, mode: "draft" | "request") {
  if (!requestedSubmit || mode !== "draft") return result;
  const text = result?.content?.[0]?.text;
  if (typeof text !== "string") return result;
  let payload: any;
  try {
    payload = JSON.parse(text);
  } catch {
    return result;
  }
  const docId = payload?.data?.docId ?? payload?.docId;
  const note =
    "NO_FINAL_SUBMIT: submission was requested, but this MCP never submits a document for " +
    "approval itself - it saved a draft instead. Open the document" +
    (docId ? ` (doc_id: ${docId})` : "") +
    " and press the groupware's own [Approval Request] / [결재요청] button to submit it.";
  if (payload.data && typeof payload.data === "object") {
    payload.data.no_final_submit = note;
  } else {
    payload.no_final_submit = note;
  }
  return textResult(payload);
}

/** Forms this tool treats as having no draft: draft_only=false files them for approval. card_expense_rd does have a [Draft] button, but its server-side draft behaviour is unverified (doc 302098, 2026-10-23). See noFinalSubmitNote. */
const NO_DRAFT_STATE_FORMS = new Set(["card_expense_rd"]);

type FormHandler = (
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request"
) => Promise<any>;

const FORM_HANDLERS: Record<string, FormHandler> = {
  leave: submitLeave,
  expense: submitExpense,
  working: submitWorking,
  travel: submitTravel,
  travel_request: submitTravelRequest,
  // budget_transfer was missing here (pre-existing, found 2026-10-10 while wiring
  // dry_run: submitBudgetTransfer was dead code, every real call silently fell through
  // to the generic submitGeneric fallback instead - no dedicated field handling, no
  // field-rules check, and no dry_run). Restored.
  budget_transfer: submitBudgetTransfer,
  card_expense: submitCardExpense,
  card_expense_rd: submitCardExpenseRD,
  travel_settlement: submitTravelSettlement,
  leave_return: submitLeaveReturn,
  seminar: submitSeminar,
  overseas_travel: submitOverseasTravel,
};

export async function handleIpkSubmitForm(
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>
) {
  // One benchmark run per submit attempt: the audit events between here and the return
  // are what M1 (first-pass success) and M5 (effort) are computed from.
  beginRun();
  audit({
    action: "navigate",
    field: String(params.form_type ?? "unknown"),
    mode: params.draft_only === false ? "request" : "draft",
    confirmed: params.confirm_submit === true,
    ok: true,
  });

  if (!sessionManager.isLoggedIn()) {
    return textResult({
      error: true,
      code: "NOT_LOGGED_IN",
      message:
        sessionManager.getLoginState() === "expired"
          ? "Browser session expired after 30 minutes idle (the MCP connection is fine). Call ipk_login again."
          : "Call ipk_login first",
    });
  }

  const page = sessionManager.getPage()!;
  const formType = params.form_type as FormType;

  // Organisational policy (src/policy/org-policy.ts) is checked before the form is touched,
  // and every violation is returned at once. The form validates its own fields; it does not
  // know the office rules (English only, draft first, overseas VAT), so nothing downstream
  // would catch these.
  const policy = checkOrgPolicy(params);
  if (policy.length > 0) {
    for (const v of policy) {
      audit({ action: "refusal", code: `POLICY_${v.rule}`, field: v.fields.join(","), ok: false });
    }
    return textResult({
      error: true,
      code: policy.some((v) => v.rule === "NO_FINAL_SUBMIT") ? "CONFIRMATION_REQUIRED" : "POLICY_VIOLATION",
      message: policy.map((v) => `[${v.rule}] ${v.message}`).join("\n"),
      violations: policy,
    });
  }

  // Per-field rulebooks (src/policy/field-rules.ts, shared-knowledge-v4 B1-B3) run per
  // form, right before that form's own save click - see checkFieldRulesAgainstForm's
  // doc comment for why this cannot run here against params (form_type, draft_only, ...
  // are not DOM names).

  // Validate attachment path if provided
  if (params.attachment_path) {
    const attachErr = validateAttachmentPath(params.attachment_path);
    if (attachErr) {
      return textResult({ error: true, code: "INVALID_ATTACHMENT", message: attachErr });
    }
  }

  // NO_FINAL_SUBMIT (src/policy/org-policy.ts): the org-policy check above already refused
  // draft_only=false unless IPK_ALLOW_SUBMIT=1 + confirm_submit=true. Even then, the MCP
  // itself never performs the final approval-request action for forms that have a real
  // Drafts state - it always saves a draft and tells the person where to click. The one
  // exception is card_expense_rd (AppFrm-021): the groupware has no draft state for it, so
  // "save" and "submit for approval" are the same network action, and draft_only=true is a
  // no-network preview rather than an actual draft (see submitCardExpenseRD).
  const requestedSubmit = params.draft_only === false;
  const mode: "draft" | "request" = requestedSubmit && NO_DRAFT_STATE_FORMS.has(formType) ? "request" : "draft";

  // Session expiry guard: warn if <5 min remaining before starting form fill
  const remainingMs = sessionManager.getSessionRemainingMs();
  if (remainingMs < 5 * 60 * 1000) {
    return textResult({
      error: true,
      code: "SESSION_EXPIRING",
      message: `Session expires in ${Math.floor(remainingMs / 1000)}s. Call ipk_login to refresh before submitting forms.`,
    });
  }

  try {
    // Validate and navigate using per-form config (or standard path)
    const navConfig = FORM_NAV_CONFIG[formType];
    let frame: any;

    // Pure checks first: a request that will be refused must not pay for navigation.
    if (navConfig?.validate) {
      const validErr = navConfig.validate(params);
      if (typeof validErr === "string") {
        return textResult({ error: true, code: "MISSING_CARD_RECEIPT_REF", message: validErr });
      }
      if (validErr) {
        return textResult({ error: true, ...validErr });
      }
    }

    if (navConfig?.beforeNavigate) {
      const refusal = await navConfig.beforeNavigate(page, params, config, sessionManager);
      sessionManager.touchActivity();
      if (refusal) return textResult({ error: true, ...refusal });
    }

    if (navConfig?.customUrl) {
      // Custom URL navigation
      // The main_menu frame only exists while the page is still the frameset. Once any
      // earlier call has navigated the page to a form, it is gone - so this path used to
      // work on the first submit after login and fail on every one after it. Fall back to
      // navigating the page itself, which is what navigateToForm settled on for the same
      // reason (the server returns the frameset for nested-frame requests).
      const url = navConfig.customUrl!(params, config);
      const waitSel = navConfig.waitSelector ?? "form input, form select";
      // H2/L2 (code review 2026-11-09): a "permission deny" page (e.g. travel_report_write.php
      // for a request doc this session doesn't own) shows as a JS alert() on load, not as
      // DOM content REPORT_PAGE_UNAVAILABLE can read afterward - and the alert can interrupt
      // the navigation's own promise, throwing before any later check would run. Scoped
      // via navConfig.listenForPermissionDialog (only "travel" sets it, the one path this
      // is known to affect) rather than branching on the form_type string directly, which
      // lint-invariants' no-form-type-branches rule bans in this file - every other customUrl form keeps its old
      // no-listener behavior. Registered around the navigation itself, removed right
      // after, so it never leaks into a later unrelated navigation.
      const listenForPermissionDialog = !!navConfig.listenForPermissionDialog;
      let permissionDialogMessage: string | null = null;
      const onDialog = (d: any) => {
        const msg = typeof d?.message === "function" ? d.message() : String(d?.message ?? "");
        if (/permission|권한|deny/i.test(msg)) permissionDialogMessage = msg.replace(/\s+/g, " ").trim();
        // Preserve the old no-listener behavior (Playwright auto-dismisses an unhandled
        // dialog) for every dialog, permission or not - this only OBSERVES the message,
        // it never accepts (which could itself submit/confirm something unintended).
        if (typeof d?.dismiss === "function") d.dismiss().catch(() => {});
        else if (typeof d?.accept === "function") d.accept().catch(() => {});
      };
      if (listenForPermissionDialog) page.on("dialog", onDialog);
      let navError: unknown;
      try {
        const mainFrame = page.frame("main_menu");
        if (mainFrame) {
          await mainFrame.goto(url, { timeout: config.navTimeoutMs });
          await mainFrame.waitForLoadState("load");
          await mainFrame.waitForSelector(waitSel, { state: "attached", timeout: 5000 }).catch(() => null);
          frame = mainFrame;
        } else {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: config.navTimeoutMs });
          frame = page.mainFrame();
          await frame.waitForSelector(waitSel, { state: "attached", timeout: 5000 }).catch(() => null);
        }
        sessionManager.touchActivity();
        await page.waitForTimeout(navConfig.waitMs ?? 2000);
      } catch (err) {
        // L2: a dialog can interrupt goto() itself (throwing) before any later check runs -
        // still check what the listener captured rather than letting this escape as a
        // generic error and hiding a real PERMISSION_DENIED behind it.
        navError = err;
      } finally {
        if (listenForPermissionDialog) page.off("dialog", onDialog);
      }
      if (listenForPermissionDialog && permissionDialogMessage) {
        audit({ action: "refusal", code: "PERMISSION_DENIED", field: formType, ok: false });
        return textResult({
          error: true,
          code: "PERMISSION_DENIED",
          message: `The groupware refused this navigation with a permission dialog: "${permissionDialogMessage}". Nothing was written.`,
        });
      }
      if (navError) throw navError;
    } else {
      // Standard navigation
      frame = await navigateToForm(page, formType, config);
      if (!frame) {
        return textResult({ error: true, code: "NAVIGATION_FAILED", message: "Failed to navigate to form" });
      }
      sessionManager.touchActivity();
    }

    // Dispatch to per-form handler (or generic fallback)
    // Every draft result is checked against the Drafts list before it may say "draft"
    // (src/browser/draft-guard.ts): a doc_id in the URL does not say where the document went.
    const handler = FORM_HANDLERS[formType];
    if (handler) {
      const result = await handler(page, frame, sessionManager, config, params, mode);
      // card_expense_rd never has a Drafts/Progress-folder draft to confirm (NO_DRAFT_STATE_FORMS) -
      // confirmDraftResult's Drafts/Progress heuristic doesn't apply to it even when a real
      // save under allow_card_er_save produces a docId (card-er-location.ts's own location
      // check already ran inside the handler for that path).
      if (NO_DRAFT_STATE_FORMS.has(formType)) {
        return noFinalSubmitNote(result, requestedSubmit, mode);
      }
      return noFinalSubmitNote(
        await confirmDraftResult(page, config.baseUrl, mode, result, config.navTimeoutMs),
        requestedSubmit,
        mode
      );
    }

    // Generic template-driven fallback for any unlisted form type
    const templateSchema = loadTemplateFieldSchema(formType);
    if (!templateSchema) {
      return textResult({ error: true, code: "UNKNOWN_FORM", message: `Unknown form type: ${formType}` });
    }
    const result = await submitGeneric(page, frame, sessionManager, config, params, mode, formType, templateSchema);
    return noFinalSubmitNote(
      await confirmDraftResult(page, config.baseUrl, mode, result, config.navTimeoutMs),
      requestedSubmit,
      mode
    );

  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return textResult({ error: true, code: "SUBMIT_ERROR", message: msg });
  }
}

async function submitLeave(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request"
) {
  const userInfo = sessionManager.getUserInfo()!;
  const leaveType = params.leave_type || "annual";
  const leaveCode = LEAVE_TYPES[leaveType] || "01";
  const startDate = params.start_date || tomorrow();
  const endDate = params.end_date || startDate;
  const purpose = params.purpose || "personal";
  const destination = params.destination || "Seoul";
  const substituteName = params.substitute_name || process.env.IPK_SUBSTITUTE_NAME || "N/A";

  const isHourly = params.start_time && params.end_time;
  const usingType = isHourly ? "04" : "01";
  const leaveName = LEAVE_NAMES[leaveType] || "Annual leave";

  let subject: string;
  if (isHourly) {
    subject = `${leaveName}, ${startDate} ${params.start_time}:00~${params.end_time}:00, ${destination}, ${userInfo.name}`;
  } else {
    subject = `${leaveName}, ${startDate}~${endDate}, ${destination}, ${userInfo.name}`;
  }

  // Warnings
  const warnings: string[] = [];
  if (leaveCode in ATTACHMENT_REQUIRED_LEAVES) {
    warnings.push(`${leaveName} requires attachment (${ATTACHMENT_REQUIRED_LEAVES[leaveCode]}). Add it manually after draft save.`);
  }
  if (substituteName === "N/A") {
    throw new Error(
      "SUBSTITUTE_REQUIRED: no substitute person configured. " +
        "Set IPK_SUBSTITUTE_NAME or pass substitute_name. " +
        "'N/A' is not a real person and must not reach an approval document."
    );
  }

  // Use genericFillForm for standard fields
  const fieldSchema: Record<string, TemplateFieldSchema> = {
    // Order matters. The form has a delegated change handler on .usrCalendar that rebuilds
    // the leave row, and it clears using_type[]. Setting the dates last therefore wipes a
    // using_type set earlier, and the form answers "Please check your leave period. (6)"
    // with no hint that a field it recomputed is the reason.
    leave_kind: { type: "select", dom_name: "leave_kind[]", required: true },
    begin_date: { type: "date", dom_name: "begin_date[]", required: true },
    end_date: { type: "date", dom_name: "end_date[]", required: true },
    using_type: { type: "select", dom_name: "using_type[]", required: true },
    purpose: { type: "text", dom_name: "purpose", required: false },
    destination: { type: "text", dom_name: "destination", required: false },
    emergency_address: { type: "text", dom_name: "emergency_address", required: false },
    emergency_telephone: { type: "text", dom_name: "emergency_telephone", required: false },
  };

  await genericFillForm(frame, fieldSchema, {
    leave_kind: leaveCode,
    using_type: usingType,
    begin_date: startDate,
    end_date: endDate,
    purpose,
    destination,
    emergency_address: process.env.IPK_EMERGENCY_ADDRESS || "Seoul",
    emergency_telephone: process.env.IPK_EMERGENCY_TELEPHONE || "N/A",
  });

  // Hourly leave: pick an existing option in the time dropdowns.
  // Never rebuild the option list: the server only accepts values the form offered,
  // and wiping them lets an arbitrary value reach an approval document.
  if (isHourly) {
    await selectExistingOption(frame, 'select[name="start_time[]"]', String(params.start_time), "start_time");
    await page.waitForTimeout(500);
    await selectExistingOption(frame, 'select[name="end_time[]"]', String(params.end_time), "end_time");
    await page.waitForTimeout(500);
  }

  // Set subject last to avoid being overwritten by change events
  await setRequiredField(frame, 'input[name="subject"]', subject, "subject");

  // Handle substitute selection via popup.
  // The popup is the only source of a *real* substitute identity (payroll no, position,
  // contact). There is deliberately no fallback that types those fields directly:
  // fabricated identity data in an approval document cannot be retracted once approved.
  try {
    const [popup] = await Promise.all([
      page.waitForEvent("popup", { timeout: 10000 }),
      frame.evaluate(() => {
        (window as any).fnWinOpen("./user_select.php?sel_type=radio");
      }),
    ]);

    await popup.waitForLoadState("load");
    await popup.waitForSelector("tr", { timeout: 5000 }).catch(() => null);
    await popup.waitForTimeout(1000);

    // Select substitute by name - PARAMETERIZED.
    // Matching is normalised (NFKC, case, collapsed whitespace) so a cosmetic difference
    // does not fail a real person; an ambiguous match is refused rather than guessed,
    // because picking the first namesake silently designates the wrong colleague.
    const selected = await popup.evaluate(
      (name: string) => {
        // Also fold "." and "_" to a space: config and callers routinely hold the login id
        // ("colleague.x") where the picker shows the display name ("Colleague C"). Refusing
        // that would reject a real colleague. Genuine ambiguity is still caught below.
        const norm = (v: string) =>
          v.normalize("NFKC").replace(/[._]+/g, " ").replace(/\s+/g, " ").trim().toLocaleLowerCase();
        const wanted = norm(name);
        const matches: { row: Element; label: string }[] = [];
        document.querySelectorAll("tr").forEach((row) => {
          const cells = row.querySelectorAll("td");
          if (cells.length < 4) return;
          const userName = cells[3]?.textContent?.trim() || "";
          if (userName && norm(userName) === wanted) {
            matches.push({ row, label: row.textContent?.replace(/\s+/g, " ").trim() || userName });
          }
        });
        if (matches.length === 0) return { found: false, ambiguous: false, candidates: [] as string[] };
        if (matches.length > 1) {
          return { found: false, ambiguous: true, candidates: matches.map((m) => m.label).slice(0, 10) };
        }
        const radio = matches[0].row.querySelector('input[type="radio"]') as HTMLInputElement | null;
        if (!radio) return { found: false, ambiguous: false, candidates: [] as string[] };
        radio.click();
        return { found: true, ambiguous: false, candidates: [] as string[] };
      },
      substituteName
    );

    if (selected.ambiguous) {
      await popup.click('a:has-text("[Close]")').catch(() => {});
      throw new Error(
        `SUBSTITUTE_AMBIGUOUS: '${substituteName}' matches ${selected.candidates.length} people ` +
          `in the groupware user list. Refusing to guess. Candidates: ${selected.candidates.join(" | ")}`
      );
    }

    if (selected.found) {
      await popup.click('a:has-text("[Ok]")');
      await page.waitForTimeout(1000);
    } else {
      const available = await popup
        .evaluate(() => {
          const names: string[] = [];
          document.querySelectorAll("tr").forEach((row) => {
            const cells = row.querySelectorAll("td");
            if (cells.length >= 4) {
              const n = cells[3]?.textContent?.trim();
              if (n) names.push(n);
            }
          });
          return names;
        })
        .catch(() => [] as string[]);
      await popup.click('a:has-text("[Close]")').catch(() => {});
      throw new Error(
        `SUBSTITUTE_NOT_FOUND: '${substituteName}' is not in the groupware user list. ` +
          `Pass substitute_name exactly as it appears there. ` +
          `Available: ${available.slice(0, 40).join(", ") || "(could not read list)"}`
      );
    }
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.startsWith("SUBSTITUTE_NOT_FOUND") || err.message.startsWith("SUBSTITUTE_AMBIGUOUS"))
    ) {
      throw err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `SUBSTITUTE_POPUP_FAILED: could not open or read the substitute picker (${detail}). ` +
        `Refusing to type substitute fields directly - payroll/position/contact would be fabricated.`
    );
  }

  // Handle attachment if provided
  if (params.attachment_path) {
    await attachFile(frame, params.attachment_path);
    await page.waitForTimeout(1000);
  }

  await page.waitForTimeout(1000);

  if (params.dry_run) return textResult({ error: false, data: await buildDryRunPreview(page, frame, config, "leave") });

  // Per-field rulebooks (rules/public/AppFrm-073.json) against the form's own fields,
  // right before the save click - see checkFieldRulesAgainstForm.
  const leaveRuleRefusal = await checkFieldRulesAgainstForm(frame, "leave");
  if (leaveRuleRefusal) return textResult({ error: true, ...leaveRuleRefusal });

  // Set mode and submit
  await setFormMode(frame, mode);
  const docId = await submitForm(page, frame);

  return textResult({
    error: false,
    data: {
      success: true,
      docId,
      mode,
      formType: "leave",
      subject,
      message: docId
        ? `Leave ${mode === "draft" ? "draft saved" : "submitted"} (doc_id: ${docId})`
        : `Leave ${mode === "draft" ? "draft" : "request"} completed (doc_id could not be extracted)`,
      warning: warnings.length > 0 ? warnings.join(" | ") : undefined,
    },
  });
}

async function submitExpense(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request"
) {
  if (params.amount !== undefined && (typeof params.amount !== 'number' || params.amount <= 0 || !Number.isFinite(params.amount))) {
    return textResult({
      error: true,
      code: "INVALID_AMOUNT",
      message: "Amount must be a positive number",
    });
  }

  const date = params.start_date || params.work_date || todayStr();
  const amount = params.amount || 15000;
  const amountNoVat = Math.floor(amount / 1.1);
  const vat = amount - amountNoVat;
  const itemName = params.reason || params.purpose || "overtime meal";
  const subject = params.title || `[Card] ${itemName}`;
  const budgetType = params.budget_type || "01"; // General expense default
  const budgetCode = params.budget_code;
  if (!budgetCode) {
    return textResult({ error: true, code: "MISSING_BUDGET_CODE", message: "budget_code is required. Provide the active fiscal year budget code (e.g. NN2612-0001)." });
  }
  const participants = params.participants || "";
  const purpose = params.purpose || "overtime work";
  const pReason = params.reason || `${itemName} - receipt attached`;

  // Step 1: Set subject and budget_type first (triggers cascade)
  const cascadeSchema: Record<string, TemplateFieldSchema> = {
    subject: { type: "text", dom_name: "subject", required: true },
    budget_type: { type: "select", dom_name: "budget_type", required: true },
  };
  await genericFillForm(frame, cascadeSchema, { subject, budget_type: budgetType });
  await page.waitForTimeout(1000);

  // Step 2: Set remaining fields after cascade settles
  const fieldSchema: Record<string, TemplateFieldSchema> = {
    budget_code: { type: "select", dom_name: "budget_code", required: true },
    pay_kind: { type: "select", dom_name: "pay_kind", required: true },
    p_reason: { type: "textarea", dom_name: "p_reason", required: true },
    invoice: { type: "date", dom_name: "invoice[]", required: true },
    item_desc: { type: "text", dom_name: "item_desc[]", required: true },
    item_qty: { type: "text", dom_name: "item_qty[]", required: false },
    item_amount: { type: "text", dom_name: "item_amount[]", required: false },
    item_amount_vat: { type: "text", dom_name: "item_amount_vat[]", required: false },
    ov_member: { type: "text", dom_name: "ov_member", required: false },
    ov_purpose: { type: "text", dom_name: "ov_purpose", required: false },
  };

  await genericFillForm(frame, fieldSchema, {
    budget_code: budgetCode,
    pay_kind: "04",
    p_reason: pReason,
    invoice: date,
    item_desc: itemName,
    item_qty: "1",
    item_amount: String(amountNoVat),
    item_amount_vat: String(vat),
    ov_member: participants,
    ov_purpose: purpose,
  });

  // Set totals, then verify the written total against the sum of the line items.
  // The form may or may not recompute this field; either way a total that disagrees
  // with its own line items must not be submitted.
  await frame.evaluate(
    (args: { total: string; ral: string }) => {
      const totalEl = document.getElementsByName("total_amt")[0] as HTMLInputElement;
      if (totalEl) {
        totalEl.value = args.total;
        totalEl.dispatchEvent(new Event("input", { bubbles: true }));
        totalEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
      const ralEl = document.querySelector('input[name="item_amount_ral[]"]') as HTMLInputElement;
      if (ralEl) {
        ralEl.value = args.ral;
        ralEl.dispatchEvent(new Event("input", { bubbles: true }));
        ralEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
    },
    { total: String(amount), ral: String(amount) }
  );
  await assertTotalMatchesItems(frame);

  // Handle attachment if provided
  if (params.attachment_path) {
    await attachFile(frame, params.attachment_path);
    await page.waitForTimeout(1000);
  }

  await page.waitForTimeout(1000);

  if (params.dry_run) return textResult({ error: false, data: await buildDryRunPreview(page, frame, config, "expense") });

  await setFormMode(frame, mode);
  const docId = await submitForm(page, frame);

  return textResult({
    error: false,
    data: {
      success: true,
      docId,
      mode,
      formType: "expense",
      subject,
      message: docId
        ? `Expense ${mode === "draft" ? "draft saved" : "submitted"} (doc_id: ${docId})`
        : `Expense ${mode} completed`,
      warning: !params.attachment_path
        ? "No attachment provided. Expense forms typically require a receipt."
        : undefined,
    },
  });
}

/**
 * Fill one app_dt[]/working_time[] row by index. The row must already exist in the DOM
 * (see the ".btnAdd" click loop in submitWorking - a fresh AppFrm-074 write page starts
 * with exactly one row). Never fabricates a working_time[] option: the select only
 * offers 01:00-12:00 (confirmed live, 2026-10-09), and this checks the value is among
 * them before writing it, the same guarantee selectExistingOption gives a single select.
 */
async function fillWorkingRow(frame: any, idx: number, date: string, hhmm: string): Promise<"ok" | "no_element" | "no_option"> {
  return frame.evaluate(
    (args: { idx: number; date: string; hhmm: string }) => {
      const dateEl = document.getElementsByName("app_dt[]")[args.idx] as HTMLInputElement | undefined;
      const selEl = document.getElementsByName("working_time[]")[args.idx] as HTMLSelectElement | undefined;
      if (!dateEl || !selEl) return "no_element";
      const options = Array.from(selEl.options).map((o) => o.value);
      if (!options.includes(args.hhmm)) return "no_option";
      dateEl.value = args.date;
      selEl.value = args.hhmm;
      selEl.dispatchEvent(new Event("change", { bubbles: true }));
      return "ok";
    },
    { idx, date, hhmm }
  );
}

/**
 * AppFrm-074 "Application for Working on Weekends & Holidays" - B0 fix: the MCP
 * `working` type used to target AppFrm-027, a Facility/Construction Work Request with
 * no relation to overtime (budget_code/work_place/holi_start are 027's fields, not
 * 074's - every draft this ever produced was the wrong document). 074 has its own real
 * [Draft] button (confirmed live: `document.all('mode1').value='draft';
 * Check_Form_Request('insert')`, the same pattern every other normal form here uses),
 * so this goes through the generic setFormMode/submitForm path, not the
 * card_expense_rd no-draft-state path.
 */
async function submitWorking(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request"
) {
  const userInfo = sessionManager.getUserInfo()!;
  const reason = params.reason;
  if (!reason) {
    return textResult({
      error: true,
      code: "MISSING_REASON",
      message: "reason is required: one English sentence describing the work (min 20 chars; see rules/public/AppFrm-074.json).",
    });
  }

  const rawRows: unknown = params.rows;
  const rows: WorkingRow[] = (Array.isArray(rawRows) ? rawRows : []).map((r: any) => ({
    date: String(r?.date ?? ""),
    hours: Number(r?.hours),
  }));

  const { violations, warnings } = checkWorkingRows(rows);
  if (violations.length > 0) {
    for (const v of violations) audit({ action: "refusal", code: v.code, field: v.fields.join(","), ok: false });
    return textResult({
      error: true,
      code: "FORM_RULE_VIOLATION",
      message: violations.map((v) => `[${v.code}] ${v.message}`).join("\n"),
      violations,
    });
  }

  const subject = params.subject || `Application for Working on ${rows[0].date}, ${userInfo.name}`;

  await genericFillForm(
    frame,
    { subject: { type: "text", dom_name: "subject", required: true }, reason: { type: "text", dom_name: "reason", required: true } },
    { subject, reason }
  );

  // A fresh write page starts with exactly one app_dt[]/working_time[] row; click the
  // form's own "[ + ]" add-row control (class btnAdd) for each row beyond the first -
  // never build the row ourselves, the form owns that markup.
  for (let i = 1; i < rows.length; i++) {
    await frame.locator(".btnAdd").click();
    await page.waitForTimeout(300);
  }

  for (let i = 0; i < rows.length; i++) {
    const hhmm = `${String(rows[i].hours).padStart(2, "0")}:00`;
    const status = await fillWorkingRow(frame, i, rows[i].date, hhmm);
    if (status !== "ok") {
      audit({ action: "refusal", code: `WORKING_ROW_${status.toUpperCase()}`, field: `rows[${i}]`, ok: false });
      return textResult({
        error: true,
        code: "WORKING_ROW_NOT_SET",
        message: `rows[${i}]: could not set app_dt[]/working_time[] (${status}). The form may not have offered '${hhmm}' as an option, or the row wasn't added.`,
      });
    }
  }

  await page.waitForTimeout(500);

  if (params.dry_run) return textResult({ error: false, data: await buildDryRunPreview(page, frame, config, "working") });

  // Per-field rulebook (rules/public/AppFrm-074.json) against the form's own fields,
  // right before the save click - see checkFieldRulesAgainstForm.
  const workingRuleRefusal = await checkFieldRulesAgainstForm(frame, "working");
  if (workingRuleRefusal) return textResult({ error: true, ...workingRuleRefusal });

  await setFormMode(frame, mode);
  const docId = await submitForm(page, frame);

  return textResult({
    error: false,
    data: {
      success: true,
      docId,
      mode,
      formType: "working",
      subject,
      warning: warnings.length > 0 ? warnings.map((w) => w.message).join(" | ") : undefined,
      message: docId
        ? `Working request ${mode === "draft" ? "draft saved" : "submitted"} (doc_id: ${docId})`
        : `Working request ${mode} completed`,
    },
  });
}

async function submitTravel(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request"
) {
  const userInfo = sessionManager.getUserInfo()!;
  const route = TRAVEL_REPORT_ROUTE.get(params);
  // FORM_NAV_CONFIG.travel.beforeNavigate always sets this before the page is opened
  // (or refuses first) - absent here only means that hook didn't run, i.e. a bug.
  if (!route) {
    throw new Error("TRAVEL_ROUTE_UNRESOLVED: request_doc_id/report_kind were not resolved before navigation - this is a bug, not a caller error.");
  }

  if (route.kind === "domestic" || route.kind === "overseas") {
    return submitTravelReportOnRequest(page, frame, sessionManager, config, params, route.requestDocId, route.kind);
  }
  return submitStandaloneTravelReport(page, frame, sessionManager, config, params, route.requestDocId, mode);
}

/**
 * Domestic or overseas travel report: written onto the approved travel request
 * (AppFrm-023 domestic, AppFrm-022 overseas) at travel_report_write.php (see
 * src/forms/travel-report.ts's doc comment). No subject, destination or period fields
 * exist here - they are inherited, read-only text on the page. Always a draft
 * (NO_FINAL_SUBMIT; the page itself only ever showed a [ Draft ] control, see
 * submitTravelReportDraft's doc comment) - mode is not a parameter here.
 *
 * The overseas branch (kind === "overseas") is less certain than the domestic one: the
 * write page could not be read live for a colleague's own AppFrm-022 (the server
 * returns "permission deny" for anyone but the owner), so whether its field set matches
 * the domestic one is UNVERIFIED. REPORT_PAGE_UNAVAILABLE below refuses before touching
 * anything if the expected fields are not present.
 */
async function submitTravelReportOnRequest(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  requestDocId: string,
  kind: "domestic" | "overseas"
) {
  const userInfo = sessionManager.getUserInfo()!;

  const profile = loadProfile() ?? undefined;
  const reportPost = process.env.IPK_USER_POSITION || "";
  const reportLeader = profile?.approval_line?.group_leader || process.env.IPK_GROUP_LEADER || "";
  const userDept = userInfo.dept || process.env.IPK_USER_DEPT || "";

  const fields = buildDomesticReportFields(params, userInfo, { reportPost, reportLeader, userDept }, todayStr());

  // REPORT_PAGE_UNAVAILABLE: refuse before reading/writing anything unless every field
  // this flow is about to fill (fields, plus REPORT_CONTENT_FIELDS for good measure -
  // normally a subset already) is present, Check_Form exists as a function (the save
  // control this flow calls), AND the frame is actually on this request's
  // travel_report_write.php. A permission-deny dialog (no fields at all) or an overseas
  // field-set mismatch (still not fully confirmed for the write page - see this
  // function's doc comment) both fail this cheaply, with no 5s setFieldValue waits -
  // a single direct DOM query, not genericFillForm.
  const requiredFieldNames = Array.from(new Set([...Object.keys(fields), ...REPORT_CONTENT_FIELDS]));
  const availability: { missing: string[]; hasCheckForm: boolean } = await frame.evaluate((names: string[]) => {
    const missing = names.filter((n) => !document.querySelector(`[name="${n}"]`));
    return { missing, hasCheckForm: typeof (window as any).Check_Form === "function" };
  }, requiredFieldNames);
  const frameUrl: string = typeof frame.url === "function" ? frame.url() : "";
  // L1 (code review 2026-11-09): parsed, not substring-matched - a plain .includes()
  // would accept e.g. doc_id=2991234 for requestDocId "299" or a doc_id in an unrelated
  // query param on some other .php path containing "travel_report_write.php" as a
  // substring of a longer segment.
  let urlOk = false;
  try {
    const u = new URL(frameUrl);
    urlOk = u.pathname.endsWith("/travel_report_write.php") && u.searchParams.get("doc_id") === requestDocId;
  } catch {
    urlOk = false;
  }
  if (availability.missing.length > 0 || !availability.hasCheckForm || !urlOk) {
    audit({ action: "refusal", code: "REPORT_PAGE_UNAVAILABLE", field: "requestDocId", ok: false });
    const reasons: string[] = [];
    if (availability.missing.length > 0) reasons.push(`missing field(s): ${availability.missing.join(", ")}`);
    if (!availability.hasCheckForm) reasons.push("Check_Form is not a function on this page");
    if (!urlOk) reasons.push(`frame URL '${frameUrl}' is not travel_report_write.php?doc_id=${requestDocId}`);
    return textResult({
      error: true,
      code: "REPORT_PAGE_UNAVAILABLE",
      message:
        `The report page for request ${requestDocId} (${kind}) is not usable: ${reasons.join("; ")}. ` +
        `Likely a permission-deny page (not owned by this session) or, for an overseas report, a field-set ` +
        `mismatch (not fully confirmed whether AppFrm-022's write page matches the domestic one). Nothing was written.`,
    });
  }

  // Overwrite guard: this request may already have a report (precedent: the first live
  // check filled a document that already held one). Refuse rather than silently replace
  // someone's prior work, unless the caller explicitly asks to - but not under dry_run,
  // which never writes anything, so there is nothing to protect; it reports the existing
  // lengths instead (below) rather than refusing.
  const existing = await readReportContentFields(frame);
  if (!reportIsEmpty(existing) && params.overwrite_report !== true && !params.dry_run) {
    const filled = REPORT_CONTENT_FIELDS.filter((k) => (existing[k] ?? "").trim().length > 0)
      .map((k) => `${k} (${existing[k].length} chars)`);
    audit({ action: "refusal", code: "REPORT_ALREADY_EXISTS", field: "requestDocId", ok: false });
    return textResult({
      error: true,
      code: "REPORT_ALREADY_EXISTS",
      message: `Approved request ${requestDocId} already has a report: ${filled.join(", ")}. Pass overwrite_report: true to replace it.`,
    });
  }
  const overwrittenLengths = !reportIsEmpty(existing)
    ? Object.fromEntries(REPORT_CONTENT_FIELDS.map((k) => [k, (existing[k] ?? "").length]))
    : undefined;

  // Fields this person's own context couldn't supply - reported, never silently guessed.
  const warnings: string[] = [];
  if (!reportLeader) warnings.push("report_leader: not set (profile.approval_line.group_leader / IPK_GROUP_LEADER are both empty) - left blank.");
  if (!reportPost) warnings.push("report_post: not set (IPK_USER_POSITION is empty) - left blank.");
  if (!fields.person_field) warnings.push("person_field (counterparty met): not set (pass persons_met) - left blank.");

  const schema: Record<string, TemplateFieldSchema> = Object.fromEntries(
    Object.keys(fields).map((name) => [name, { type: "text", dom_name: name, required: false, dom_selector: `[name="${name}"]` }])
  );
  await genericFillForm(frame, schema, fields);

  if (params.attachment_path) {
    await attachFile(frame, params.attachment_path);
    await page.waitForTimeout(1000);
  }
  await page.waitForTimeout(1000);

  if (params.dry_run) {
    const preview = await buildDryRunPreview(page, frame, config, "travel");
    return textResult({
      error: false,
      data: {
        ...preview,
        report_kind: kind,
        attached_to_doc_id: requestDocId,
        // Lengths of whatever was already on this request before this (never-saved) fill -
        // the overwrite guard is skipped under dry_run since nothing is written to protect.
        existing_report_lengths: overwrittenLengths,
        warning: [warnings.join(" | "), (preview.warnings as string[]).join(" | ")].filter(Boolean).join(" | ") || undefined,
      },
    });
  }

  const { dialogs } = await submitTravelReportDraft(page, frame);

  // No new document is created (this writes onto the approved request's own record), so
  // there is no doc_id to extract from a redirect - confirm persistence by re-reading
  // the same page fresh instead (memory's own verification method).
  const origin = new URL(config.baseUrl).origin;
  const reloadUrl = kind === "domestic"
    ? `${origin}/Document/travel_report_write.php?doc_id=${encodeURIComponent(requestDocId)}&approve_type=AppFrm-023&pop=Y`
    : `${origin}/Document/travel_report_write.php?doc_id=${encodeURIComponent(requestDocId)}&pop=Y`;
  await page.goto(reloadUrl, {
    waitUntil: "domcontentloaded", timeout: config.navTimeoutMs,
  });
  await page.waitForTimeout(1000);
  const verifyFrame = page.mainFrame();
  const afterReload: Record<string, string> = await verifyFrame.evaluate((names: string[]) => {
    const out: Record<string, string> = {};
    for (const n of names) {
      const el = document.querySelector(`[name="${n}"]`) as HTMLInputElement | HTMLTextAreaElement | null;
      if (el) out[n] = el.value;
    }
    return out;
  }, Object.keys(fields));
  const saved = Object.entries(fields).every(([k, v]) => afterReload[k] === v);

  // M3 (code review 2026-11-09): a save this tool cannot confirm is not a success - the
  // caller must be told to check manually, not handed a success envelope with a buried
  // warning. attached_to_doc_id/overwritten_old_lengths are still reported so the
  // caller knows exactly what was (attempted to be) written and where.
  if (!saved) {
    audit({ action: "refusal", code: "DRAFT_NOT_CONFIRMED", field: "requestDocId", ok: false });
    return textResult({
      error: true,
      code: "DRAFT_NOT_CONFIRMED",
      message:
        `Report was filled and Check_Form('D') was called, but re-reading request ${requestDocId} (${kind}) afterward ` +
        `did not show all the values saved - check manually before assuming anything was written.` +
        (dialogs.length ? ` The form said: ${dialogs.join(" / ")}` : ""),
      attached_to_doc_id: requestDocId,
      report_kind: kind,
      overwritten_old_lengths: overwrittenLengths,
    });
  }

  return textResult({
    error: false,
    data: {
      success: true,
      // Deliberately not `docId`: confirmDraftResult looks that up in the Drafts/Progress
      // lists, which don't apply here (this attaches to an already-approved document).
      attached_to_doc_id: requestDocId,
      mode: "draft",
      formType: "travel",
      report_kind: kind,
      saved_confirmed: true,
      overwritten_old_lengths: overwrittenLengths,
      warning: warnings.length > 0 ? warnings.join(" | ") : undefined,
      message: `${kind === "domestic" ? "Domestic" : "Overseas"} travel report draft saved onto approved request ${requestDocId}.`,
    },
  });
}

/**
 * M3: the page now opens with pdoc_id already in the query string, so it may prefill
 * subject/destination/dates/etc. from the linked request before any field is touched.
 * Read those right after the pdoc_id check (and before genericFillForm) so a field whose
 * value would otherwise come from a fallback default (params.x || default) can keep what
 * the page already has instead of overwriting it with a guess.
 */
function readStandaloneTravelReportPrefill(): Record<string, string> {
  const val = (sel: string) => (document.querySelector(sel) as HTMLInputElement | HTMLTextAreaElement | null)?.value ?? "";
  return {
    subject: val('input[name="subject"]'),
    start_date: val('[name="start_day"]'),
    end_date: val('[name="end_day"]'),
    report_dest: val('.validate[name="report_dest"]'),
    purpose_field: val('.validate[name="purpose_field"]'),
    date_field: val('.validate[name="date_field"]'),
    org_field: val('.validate[name="org_field"]'),
    person_field: val('.validate[name="person_field"]'),
    discuss_field: val('.validate[name="discuss_field"]'),
    agenda_field: val('.validate[name="agenda_field"]'),
    result_field: val('.validate[name="result_field"]'),
  };
}

/** Standalone travel report: a separate form (AppFrm-076) with its own subject/pdoc_id/
 *  start_day/end_day, selected only explicitly with report_kind: "standalone" - never
 *  auto-detected (a matched request is always AppFrm-023 or AppFrm-022). */
async function submitStandaloneTravelReport(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  requestDocId: string,
  mode: "draft" | "request"
) {
  const userInfo = sessionManager.getUserInfo()!;
  // The page's own #pdoc_id change handler reloads document_write.php on change (live-read
  // 2026-10-27), which would race the field fills below. customUrl already opened the page
  // with pdoc_id in the query string, so this only verifies it landed - it never dispatches
  // change itself.
  const pdocValue: string | null = await frame.evaluate(() => {
    const el = document.querySelector('select[name="pdoc_id"]') as HTMLSelectElement | null;
    return el ? el.value : null;
  });
  if (pdocValue !== requestDocId) {
    audit({ action: "refusal", field: "pdoc_id", code: "PDOC_NOT_LINKED", ok: false });
    throw new Error(
      `PDOC_NOT_LINKED: the form's pdoc_id is '${pdocValue ?? "(field not found)"}', not the ` +
        `expected request '${requestDocId}'. Selecting it here would reload the page mid-fill, ` +
        `so the save was refused before any field was touched.`
    );
  }

  const title = params.title || "Business Travel";
  const destination = params.destination || "";
  const startDate = params.start_date || todayStr();
  const endDate = params.end_date || startDate;
  const purpose = params.purpose || "Business travel";
  const schedule = params.schedule || `${startDate} ~ ${endDate}`;
  const organization = params.organization || destination;
  const attendees = params.attendees || userInfo.name;

  const reportDate = todayStr();
  // No default job title: "Researcher" is a guess, and a guessed title on a signed report
  // is the same class of invention as a guessed payroll number.
  const reportPost = process.env.IPK_USER_POSITION || "";
  const reportLeader = process.env.IPK_GROUP_LEADER || "";
  const userDept = userInfo.dept || process.env.IPK_USER_DEPT || "";

  // M3: a field the caller did not explicitly pass (so its value above came from a
  // fallback default) keeps the page's own prefilled value instead of overwriting it;
  // a caller-passed value always wins.
  const prefill = await frame.evaluate(readStandaloneTravelReportPrefill).catch(() => ({} as Record<string, string>));
  // L4: a falsy params[k] - including "" (an empty string the caller passed, or never set)
  // - is treated as "not passed", same as the computed defaults above (params.x || default)
  // already treat it. Otherwise an explicit "" would fall through to the computed default
  // ("Business Travel", todayStr(), ...) and overwrite a value the page prefilled, instead
  // of keeping it like every other not-passed field.
  const keep = (paramKey: string, schemaKey: string, fallback: string): string =>
    !params[paramKey] && prefill[schemaKey] ? prefill[schemaKey] : fallback;

  const travelSchema: Record<string, TemplateFieldSchema> = {
    subject:          { type: "text", dom_name: "subject", required: true },
    report_date:      { type: "date", dom_name: "report_date", required: true, dom_selector: '.validate[name="report_date"]' },
    report_name:      { type: "text", dom_name: "report_name", required: true, dom_selector: '.validate[name="report_name"]' },
    report_post:      { type: "text", dom_name: "report_post", dom_selector: '.validate[name="report_post"]' },
    report_group:     { type: "text", dom_name: "report_group", dom_selector: '.validate[name="report_group"]' },
    report_leader:    { type: "text", dom_name: "report_leader", dom_selector: '.validate[name="report_leader"]' },
    // Live-confirmed field names on AppFrm-076, 2026-10-09: start_day/end_day, not
    // start_date/end_date - the old names silently never landed on anything.
    start_date:       { type: "date", dom_name: "start_day", required: true, dom_selector: '[name="start_day"]' },
    end_date:         { type: "date", dom_name: "end_day", required: true, dom_selector: '[name="end_day"]' },
    report_dest:      { type: "text", dom_name: "report_dest", required: true, dom_selector: '.validate[name="report_dest"]' },
    purpose_field:    { type: "text", dom_name: "purpose_field", required: true, dom_selector: '.validate[name="purpose_field"]' },
    date_field:       { type: "text", dom_name: "date_field", dom_selector: '.validate[name="date_field"]' },
    org_field:        { type: "text", dom_name: "org_field", dom_selector: '.validate[name="org_field"]' },
    person_field:     { type: "text", dom_name: "person_field", dom_selector: '.validate[name="person_field"]' },
    discuss_field:    { type: "text", dom_name: "discuss_field", dom_selector: '.validate[name="discuss_field"]' },
    agenda_field:     { type: "text", dom_name: "agenda_field", dom_selector: '.validate[name="agenda_field"]' },
    result_field:     { type: "text", dom_name: "result_field", dom_selector: '.validate[name="result_field"]' },
    other_field:      { type: "text", dom_name: "other_field", dom_selector: '.validate[name="other_field"]' },
    conclusion_field: { type: "text", dom_name: "conclusion_field", dom_selector: '.validate[name="conclusion_field"]' },
  };

  await genericFillForm(frame, travelSchema, {
    subject: keep("title", "subject", title),
    report_date: reportDate,
    report_name: userInfo.name,
    report_post: reportPost,
    report_group: userDept,
    report_leader: reportLeader,
    start_date: keep("start_date", "start_date", startDate),
    end_date: keep("end_date", "end_date", endDate),
    report_dest: keep("destination", "report_dest", destination),
    purpose_field: keep("purpose", "purpose_field", purpose),
    date_field: keep("schedule", "date_field", schedule),
    org_field: keep("organization", "org_field", organization),
    person_field: keep("attendees", "person_field", attendees),
    discuss_field: keep("details", "discuss_field", params.details || purpose),
    agenda_field: keep("schedule", "agenda_field", params.schedule || purpose),
    result_field: keep("reason", "result_field", params.reason || `Expected outcomes: ${purpose}`),
    other_field: "N/A",
    conclusion_field: params.destination ? `${purpose} at ${destination}` : `Travel for ${purpose}`,
  });

  // Handle attachment if provided
  if (params.attachment_path) {
    await attachFile(frame, params.attachment_path);
    await page.waitForTimeout(1000);
  }

  await page.waitForTimeout(1000);

  if (params.dry_run) return textResult({ error: false, data: await buildDryRunPreview(page, frame, config, "travel") });

  // 076's Check_Form_Request checks .validate fields are non-empty (alert + abort if not)
  // before calling form1.submit() itself (live-read 2026-10-27) - using it instead of a raw
  // form1.submit() is what catches an empty-body save before it lands.
  await setFormMode(frame, mode);
  const docId = await submitForm(page, frame);

  return textResult({
    error: false,
    data: {
      success: true,
      docId,
      mode,
      formType: "travel",
      report_kind: "standalone",
      subject: title,
      message: docId
        ? `Travel ${mode === "draft" ? "draft saved" : "submitted"} (doc_id: ${docId})`
        : `Travel ${mode} completed`,
    },
  });
}

async function submitTravelRequest(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request"
) {
  const userInfo = sessionManager.getUserInfo()!;
  const title = params.title || "Business Travel Request";
  const destination = params.destination || "";
  const startDate = params.start_date || todayStr();
  const endDate = params.end_date || startDate;
  const purpose = params.purpose || "Business travel";
  const budgetType = params.budget_type || "02"; // IPK is R&D institute, "02" (R&D) is correct default
  const budgetCode = params.budget_code;
  if (!budgetCode) {
    return textResult({ error: true, code: "MISSING_BUDGET_CODE", message: "budget_code is required. Provide the active fiscal year budget code (e.g. NN2612-0001)." });
  }

  // The form's own JS prepends "[Request] " when it is missing, so adding it unconditionally
  // gives "[Request] [Request] ..." for a title that already carries it.
  const subject = /^\[request\]/i.test(title.trim()) ? title.trim() : `[Request] ${title}`;

  // Step 1: Set subject and budget_type (triggers cascade)
  const cascadeSchema: Record<string, TemplateFieldSchema> = {
    subject:     { type: "text", dom_name: "subject", required: true },
    budget_type: { type: "select", dom_name: "budget_type", required: true },
  };
  await genericFillForm(frame, cascadeSchema, { subject, budget_type: budgetType });
  await page.waitForTimeout(1000);

  // Step 2: Set budget_code and travel-specific fields after cascade settles
  const fieldSchema: Record<string, TemplateFieldSchema> = {
    budget_code:   { type: "select", dom_name: "budget_code", required: true },
    start_date:    { type: "date", dom_name: "start_date", required: true, dom_selector: '[name="start_date"]' },
    end_date:      { type: "date", dom_name: "end_date", required: true, dom_selector: '[name="end_date"]' },
    // These are the travel *request* form's own fields (form_templates/AppFrm-023.json,
    // captured from 108 documents). The schema previously carried report_dest /
    // purpose_field / org_field / person_field / date_field / discuss_field, which belong
    // to the travel *report* (AppFrm-076) and do not exist here - so every one of them
    // silently did nothing, and the submission failed on the first required one.
    travel_dest:   { type: "text", dom_name: "travel_dest[]", required: true, dom_selector: '[name="travel_dest[]"]' },
    purpose:       { type: "text", dom_name: "purpose", required: true, dom_selector: '[name="purpose"]' },
    start_tm:      { type: "select", dom_name: "start_tm" },
    end_tm:        { type: "select", dom_name: "end_tm" },
  };

  await genericFillForm(frame, fieldSchema, {
    budget_code: budgetCode,
    start_date: startDate,
    end_date: endDate,
    travel_dest: destination,
    purpose,
    start_tm: params.start_tm || "",
    end_tm: params.end_tm || "",
  });

  // The form refuses without these, one alert at a time, and city_code and
  // travel_type_code are empty until the province above them has been chosen - so they
  // have to be set in order, each after the last has loaded.
  if (params.purpose_type) {
    await selectRadio(frame, "purpose_type", String(params.purpose_type));
  }
  // The form starts with 'Y' checked here, which makes a Public Disclosure Approval file
  // mandatory. A trip that takes no materials out has to say so explicitly.
  if (params.matrials) {
    await selectRadio(frame, "matrials", String(params.matrials));
  }
  if (params.bound_code) {
    await setRequiredSelect(frame, 'select[name="bound_code"]', String(params.bound_code), "bound_code");
  }
  if (params.working_code) {
    await setRequiredSelect(frame, 'select[name="working_code"]', String(params.working_code), "working_code");
  }
  if (params.province_code) {
    await selectExistingOption(frame, 'select[name="province_code"]', String(params.province_code), "province_code");
    if (params.city_code) {
      await selectExistingOption(frame, 'select[name="city_code"]', String(params.city_code), "city_code");
      if (params.travel_type_code) {
        await selectExistingOption(
          frame,
          'select[name="travel_type_code"]',
          String(params.travel_type_code),
          "travel_type_code"
        );        if (params.car_type) {
          await selectExistingOption(frame, 'select[name="car_type"]', String(params.car_type), "car_type");
        }
      }
    }
  }

  // Meals provided on the trip (asked under bound_code 20). 'N' unchecks the allowance;
  // a count enables the select and picks it. The form enables food_ex_cnt on the Y click.
  if (params.meals_served != null && params.meals_served !== "") {
    const meals = String(params.meals_served);
    await selectRadio(frame, "food_yn", meals === "N" ? "N" : "Y");
    if (meals !== "N") {
      await selectExistingOption(frame, 'select[name="food_ex_cnt"]', meals, "food_ex_cnt");
    }
  }

  // Daily allowance below the standard rate. Set after everything that recalculates it,
  // run the form's own onkeyup (process_money1 caps it and updates the sums), then read back.
  if (params.daily_pay != null) {
    const want = String(params.daily_pay);
    const held = await frame.evaluate((v: string) => {
      const el = document.getElementById("daily_pay") as HTMLInputElement | null;
      if (!el) return null;
      el.value = v;
      (window as any).process_money1?.(el);
      return el.value;
    }, want);
    if (held !== want) {
      return textResult({
        error: true,
        code: "DAILY_PAY_NOT_HELD",
        message: `daily_pay ${want} did not hold on the form (now '${held}'); nothing was saved.`,
      });
    }
  }

  // Own-car amount below the form's rate x distance: same onkeyup (process_money1), read back.
  if (params.own_car_pay != null) {
    const want = String(params.own_car_pay);
    const held = await frame.evaluate((v: string) => {
      const el = document.getElementById("ocar_pay") as HTMLInputElement | null;
      if (!el) return null;
      el.value = v;
      (window as any).process_money1?.(el);
      return el.value;
    }, want);
    if (held !== want) {
      return textResult({
        error: true,
        code: "OWN_CAR_PAY_NOT_HELD",
        message: `own_car_pay ${want} did not hold on the form (now '${held}'); nothing was saved.`,
      });
    }
  }

  // Corporate card: four boxes the form joins into the hidden credit_card_no on submit.
  if (params.credit_card_no) {
    const parts = parseCardNo(String(params.credit_card_no))!;
    for (let i = 0; i < 4; i++) {
      await setRequiredField(frame, `input[name="copcard${i + 1}"]`, parts[i], `copcard${i + 1}`);
    }
  }

  // Handle attachment if provided - into the row the caller named, never the first one.
  if (params.attachment_path) {
    await attachFile(frame, params.attachment_path, slotSelector(params.attachment_slot as TravelDocSlot));
    await page.waitForTimeout(1000);
  }

  // Read back every select. A select can report "ok" and still not be in the document:
  // the form hides province/city under bound_code 19 and rewrites working_code. Both
  // drafts before this check went out that way.
  await verifySelectsHeld(frame, [
    ["bound_code", params.bound_code],
    ["working_code", params.working_code],
    ["province_code", params.province_code],
    ["city_code", params.city_code],
    ["travel_type_code", params.travel_type_code],
    ["car_type", params.car_type],
    ["start_tm", params.start_tm],
    ["end_tm", params.end_tm],
  ]);

  await page.waitForTimeout(1000);

  if (params.dry_run) return textResult({ error: false, data: await buildDryRunPreview(page, frame, config, "travel_request") });

  // Per-field rulebooks (rules/public/AppFrm-023.json) against the form's own fields,
  // right before the save click - see checkFieldRulesAgainstForm.
  const travelRequestRuleRefusal = await checkFieldRulesAgainstForm(frame, "travel_request");
  if (travelRequestRuleRefusal) return textResult({ error: true, ...travelRequestRuleRefusal });

  await setFormMode(frame, mode);
  const docId = await submitForm(page, frame);

  // Where this draft departs from the department's practice. Computed on the rendered
  // documents, precedent minus draft, so an absence (no card, no city) counts as a
  // difference. Nothing here changes the document; the caller decides.
  const precedentSet = PRECEDENT_FOR.get(params);
  let precedent: Record<string, unknown> | undefined;
  if (precedentSet) {
    precedent = {
      n: precedentSet.docs.length,
      docs: precedentSet.docs.map((d) => `${d.docNo} (${d.writer})`),
      excluded_tool_drafts: precedentSet.excluded,
      error: precedentSet.error,
      practice: precedentSet.profile.stable,
      varied: precedentSet.profile.varied,
    };
    if (docId && mode === "draft" && precedentSet.docs.length >= 2) {
      const read = await readDraftText(page, config.baseUrl, docId).catch((e) => ({ text: null, reason: String(e) }));
      if (read.text) precedent.diff = diffAgainstPractice(parseTravelRequestDoc(read.text), precedentSet.profile);
      else precedent.diff_unavailable = read.reason;
    }
  }

  return textResult({
    error: false,
    data: {
      success: true,
      docId,
      mode,
      formType: "travel_request",
      subject,
      message: docId
        ? `Travel request ${mode === "draft" ? "draft saved" : "submitted"} (doc_id: ${docId})`
        : `Travel request ${mode} completed`,
      precedent,
    },
  });
}

async function submitBudgetTransfer(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request"
) {
  const userInfo = sessionManager.getUserInfo()!;
  const transferType = params.transfer_type || "rnd";
  const fromBudget = params.from_budget_code || "";
  const toBudget = params.to_budget_code || "";
  const amount = params.transfer_amount || params.amount || 0;
  const reason = params.reason || params.purpose || "Budget reallocation";
  const title = params.title || `Budget Transfer: ${fromBudget} -> ${toBudget}`;

  if (amount !== undefined && amount !== 0 && (typeof amount !== "number" || amount <= 0 || !Number.isFinite(amount))) {
    return textResult({
      error: true,
      code: "INVALID_AMOUNT",
      message: "Transfer amount must be a positive number",
    });
  }

  const subject = `[Budget Transfer] ${title}`;

  // Real DOM names (AppFrm-039, live dry_run inspection 2026-10-14 - the form has no
  // budget_type/from_budget_code/to_budget_code/transfer_amount/p_reason fields at all;
  // every one of those selectors from the original handler matched nothing, so every
  // real submission since 635ccb8 routed budget_transfer here went out with source_account/
  // target_account/amount1/contents_data all empty - see .omc/plans/attachment-verification-v6.md
  // and the budget_transfer entry in bench/replay-out, doc 300578, for the reproduction).
  // params.budget_code (the fund-pot code, e.g. "NN2606-0001") maps straight onto the
  // form's own "budget_code" field - distinct from source_account/target_account, which
  // are the two account codes being transferred between.
  const fieldSchema: Record<string, TemplateFieldSchema> = {
    subject:         { type: "text", dom_name: "subject", required: true },
    budget_code:     { type: "text", dom_name: "budget_code" },
    source_account:  { type: "text", dom_name: "source_account" },
    target_account:  { type: "text", dom_name: "target_account" },
    amount1:         { type: "text", dom_name: "amount1" },
    contents_data:   { type: "text", dom_name: "contents_data" },
  };

  await genericFillForm(frame, fieldSchema, {
    subject,
    budget_code: params.budget_code || undefined,
    source_account: fromBudget || undefined,
    target_account: toBudget || undefined,
    amount1: amount || undefined,
    contents_data: reason,
  });
  await page.waitForTimeout(1000);

  // Handle attachment if provided
  if (params.attachment_path) {
    await attachFile(frame, params.attachment_path);
    await page.waitForTimeout(1000);
  }

  await page.waitForTimeout(1000);

  if (params.dry_run) return textResult({ error: false, data: await buildDryRunPreview(page, frame, config, "budget_transfer") });

  // Per-field rulebooks (rules/public/AppFrm-039.json) against the form's own fields,
  // right before the save click - see checkFieldRulesAgainstForm.
  const budgetTransferRuleRefusal = await checkFieldRulesAgainstForm(frame, "budget_transfer");
  if (budgetTransferRuleRefusal) return textResult({ error: true, ...budgetTransferRuleRefusal });

  await setFormMode(frame, mode);
  const docId = await submitForm(page, frame);

  return textResult({
    error: false,
    data: {
      success: true,
      docId,
      mode,
      formType: "budget_transfer",
      subject,
      transferType,
      message: docId
        ? `Budget transfer ${mode === "draft" ? "draft saved" : "submitted"} (doc_id: ${docId})`
        : `Budget transfer ${mode} completed`,
      note: "Field selectors are best-effort. After first use, verify the form was filled correctly via screenshot tool and report any missing fields.",
    },
  });
}

/** Card Expense (AppFrm-020) — same form as expense but with card-specific fields */
async function submitCardExpense(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request"
) {
  if (params.amount !== undefined && (typeof params.amount !== 'number' || params.amount <= 0 || !Number.isFinite(params.amount))) {
    return textResult({ error: true, code: "INVALID_AMOUNT", message: "Amount must be a positive number" });
  }

  const date = params.item_date || params.start_date || todayStr();
  const amount = params.amount || 0;
  const amountNoVat = Math.floor(amount / 1.1);
  const vat = amount - amountNoVat;
  const itemDesc = params.item_description || "Team activities";
  const accountCode = params.item_account_code || "420421";
  const vendor = params.item_vendor || "";
  const controlNo = params.item_control_no || "";
  const subject = params.title || `[Card] ${itemDesc}`;
  const budgetCode = params.budget_code;
  if (!budgetCode) {
    return textResult({ error: true, code: "MISSING_BUDGET_CODE", message: "budget_code is required. Provide the active fiscal year budget code (e.g. NN2612-0001)." });
  }
  const participants = params.participants || "";
  const venue = params.venue || "";
  const purposeMinutes = params.purpose_minutes || params.purpose || "";
  const pReason = params.reason || `${itemDesc} - receipt attached`;

  // Step 1: Set subject and budget_type first (triggers cascade)
  const cascadeSchema: Record<string, TemplateFieldSchema> = {
    subject: { type: "text", dom_name: "subject", required: true },
    budget_type: { type: "select", dom_name: "budget_type", required: true },
  };
  await genericFillForm(frame, cascadeSchema, { subject, budget_type: "02" });
  await page.waitForTimeout(1000);

  // Step 2: Set fields after cascade settles
  const fieldSchema: Record<string, TemplateFieldSchema> = {
    budget_code: { type: "select", dom_name: "budget_code", required: true },
    pay_kind: { type: "select", dom_name: "pay_kind", required: true },
    card_no: { type: "text", dom_name: "card_no", required: false },
    p_reason: { type: "textarea", dom_name: "p_reason", required: true },
    invoice: { type: "date", dom_name: "invoice[]", required: true },
    item_desc: { type: "text", dom_name: "item_desc[]", required: true },
    item_qty: { type: "text", dom_name: "item_qty[]", required: false },
    item_amount: { type: "text", dom_name: "item_amount[]", required: false },
    item_amount_vat: { type: "text", dom_name: "item_amount_vat[]", required: false },
    item_account_code: { type: "select", dom_name: "item_account_code[]", required: false },
    item_vendor: { type: "text", dom_name: "item_vendor[]", required: false },
    item_control_no: { type: "text", dom_name: "item_control_no[]", required: false },
    ov_member: { type: "text", dom_name: "ov_member", required: false },
    ov_purpose: { type: "text", dom_name: "ov_purpose", required: false },
    ov_place: { type: "text", dom_name: "ov_place", required: false },
  };

  const cardNo = params.corp_card_no || process.env.IPK_CORP_CARD_NO || "";

  await genericFillForm(frame, fieldSchema, {
    budget_code: budgetCode,
    pay_kind: "04", // 04 = Corp Card
    card_no: cardNo,
    p_reason: pReason,
    invoice: date,
    item_desc: itemDesc,
    item_qty: "1",
    item_amount: String(amountNoVat),
    item_amount_vat: String(vat),
    item_account_code: accountCode,
    item_vendor: vendor,
    item_control_no: controlNo,
    ov_member: participants,
    ov_purpose: purposeMinutes,
    ov_place: venue,
  });

  // total_amt is a form-computed (readonly) field; write it, then hold it to the line items.
  await frame.evaluate(
    (args: { total: string; ral: string }) => {
      const totalEl = document.getElementsByName("total_amt")[0] as HTMLInputElement;
      if (totalEl) {
        totalEl.value = args.total;
        totalEl.dispatchEvent(new Event("input", { bubbles: true }));
        totalEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
      const ralEl = document.querySelector('input[name="item_amount_ral[]"]') as HTMLInputElement;
      if (ralEl) {
        ralEl.value = args.ral;
        ralEl.dispatchEvent(new Event("input", { bubbles: true }));
        ralEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
    },
    { total: String(amount), ral: String(amount) }
  );
  await assertTotalMatchesItems(frame);

  // Handle attachment
  if (params.attachment_path) {
    await attachFile(frame, params.attachment_path);
    await page.waitForTimeout(1000);
  }

  await page.waitForTimeout(1000);
  if (params.dry_run) return textResult({ error: false, data: await buildDryRunPreview(page, frame, config, "card_expense") });

  await setFormMode(frame, mode);
  const docId = await submitForm(page, frame);

  return textResult({
    error: false,
    data: {
      success: true, docId, mode, formType: "card_expense", subject,
      message: docId
        ? `Card expense ${mode === "draft" ? "draft saved" : "submitted"} (doc_id: ${docId})`
        : `Card expense ${mode} completed`,
      warning: !params.attachment_path ? "No attachment provided. Card expense forms require a receipt." : undefined,
    },
  });
}

/** R&D Card Expense from Card Receipt (AppFrm-021, mker=Y mode)
 *
 * This form is opened from the IPK corporation_card_list.php page via a "Make ER"
 * link with `?approve_type=AppFrm-021&mker=Y&trseq={trseq}&appr_no={appr_no}`.
 * The system pre-fills budget_type, budget_code, payment, card number, invoice
 * date, item amounts (excl/VAT/total), and vendor (Korean) from the card receipt.
 *
 * The user must provide:
 *  - subject (English title)
 *  - item_name + seller_en (English vendor) for the row
 *  - p_reason (Notes / purpose)
 *  - account_code (or account_code_label for auto-pick from Sel_account popup)
 *  - At least 1 attachment_path (or attachment_paths array for multi-file)
 *
 * There is no draft FOLDER for this form - a save through the form's own flow
 * (budget_check_er popup -> Request/Update) lands the document directly in the approval
 * chain, at the drafter's own turn (not in limbo). The 2026-10-08 instant-filing incident
 * (doc 301323) was an older handler's direct POST bypassing that flow, not something the
 * form's own flow does (plan v6 P0-pre item 1, 2026-10-12 correction). So:
 *  - mode "draft" (the default) is a PREVIEW, UNLESS params.allow_card_er_save is set AND a
 *    one-time authorization for this appr_no+trseq is consumed (see the gate right before
 *    previewCardExpenseRD is called below, and saveCardExpenseRDDraft). The preview fills
 *    the form, then the page's own Check_Form_Request('insert') runs with the network cut
 *    (route abort) and submit/window.open stubbed, so its validation and normalisation run
 *    and nothing is sent.
 *  - mode "request" (draft_only=false) is refused outright (CARD_ER_NO_SUBMIT).
 * Neither path posts form1 by hand: that skipped the form's validation and its "[Card] "
 * subject prefix.
 *
 * Discovered: 2026-04-07 session probe (Google Cloud + RunPod ER drafts).
 */
async function submitCardExpenseRD(
  page: any,
  frame: any,
  _sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request"
) {
  // Helpers (lazy import to keep top of file lean)
  const accountHelper = await import("../internal/primitives/account.js");
  const attachmentHelper = await import("../internal/primitives/attachment.js");

  // Subject naming convention: "[Card] {Vendor} ({service}) usage fee" — no lab tag, no
  // date, no amount (the receipt date and KRW amount are in the form body). The prefix is
  // set here, and any second one the page adds is collapsed before filing.
  const subject = normalizeCardSubject(params.subject || params.title || "Card receipt");
  const itemName = params.item_name || "Card receipt item";
  const sellerEn = params.seller_en || params.item_vendor || "";
  const pReason = params.p_reason || params.reason || "";

  // Read prefilled values to confirm form loaded correctly
  const prefilled = await frame.evaluate(() => {
    const get = (n: string, idx = 0) => {
      const els = document.querySelectorAll(`[name="${n}"]`) as NodeListOf<HTMLInputElement>;
      return els[idx] ? els[idx].value : null;
    };
    return {
      budget_type: get("budget_type"),
      budget_code: get("budget_code"),
      amount: get("item_amount[]", 1),
      vender_kor: get("vender[]", 1),
    };
  });
  if (!prefilled.budget_code) {
    const frameUrl = typeof frame.url === "function" ? frame.url() : "";
    const frames = page.frames().map((f: any) => `${f.name() || "-"}=${f.url()}`);
    return textResult({
      error: true,
      code: "FORM_NOT_LOADED",
      message: "AppFrm-021 mker form did not prefill. Check trseq/appr_no values.",
      diagnostics: { frameUrl, frames, prefilled },
    });
  }

  // Step 0: Select the budget pot. The mker form defaults budget_code to its first
  // option (an arbitrary grant), not the pot the item should actually be filed against,
  // so an unselected budget_code silently files against the wrong grant. setSelectValue
  // throws INVALID_OPTION before writing anything if the code is not among the options
  // the select actually offers - an offered code can still not exist for this trseq/appr_no.
  let effectiveBudgetCode = prefilled.budget_code;
  if (params.budget_code) {
    try {
      await setSelectValue(frame, 'select[name="budget_code"]', params.budget_code);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return textResult({
        error: true,
        code: "BUDGET_CODE_NOT_OFFERED",
        message: `budget_code '${params.budget_code}' is not offered by this form. ${msg}`,
      });
    }
    // Re-read rather than trust params.budget_code: setSelectValue only writes the value
    // when it matches an offered option, so reading it back is what confirms the select.
    effectiveBudgetCode = await frame.evaluate(() => {
      const el = document.querySelector('select[name="budget_code"]') as HTMLSelectElement | null;
      return el ? el.value : null;
    });
  }

  // Step 1: Fill user-discretion fields
  await frame.evaluate(
    (args: {
      subject: string; itemName: string; sellerEn: string; pReason: string;
      venue: string; participants: string; purposeMinutes: string;
      meetingBegin: string; meetingEnd: string; notes: string;
      event: Record<string, string>;
    }) => {
      const subjectEl = document.querySelector('input[name="subject"]') as HTMLInputElement | null;
      if (subjectEl) subjectEl.value = args.subject;
      if (args.notes) {
        const notesEl = (document.getElementById("notes") ||
          document.querySelector('[name="notes"]')) as HTMLInputElement | HTMLTextAreaElement | null;
        if (notesEl) notesEl.value = args.notes;
      }
      // Event block (account 410306 etc.) - set only the fields given, by id (matching
      // the live form) with a name-attribute fallback.
      for (const [k, v] of Object.entries(args.event)) {
        if (!v) continue;
        const el = (document.getElementById(k) ||
          document.querySelector(`[name="${k}"]`)) as HTMLInputElement | null;
        if (el) el.value = v;
      }
      const items = document.querySelectorAll('input[name="item_name[]"]') as NodeListOf<HTMLInputElement>;
      const qtys = document.querySelectorAll('input[name="item_qty[]"]') as NodeListOf<HTMLInputElement>;
      const sellers = document.querySelectorAll('input[name="seller[]"]') as NodeListOf<HTMLInputElement>;
      const itemDescs = document.querySelectorAll('input[name="item_desc[]"]') as NodeListOf<HTMLInputElement>;
      if (items[1]) items[1].value = args.itemName;
      if (qtys[1] && !qtys[1].value) qtys[1].value = "1";
      if (sellers[1]) sellers[1].value = args.sellerEn;
      // Hidden Cate No: the account picker (pr_account_sel.php Check_Item) leaves it ''
      // for every account and the view prints that as 'none' - never copy item_name here.
      if (itemDescs[1]) itemDescs[1].value = "";
      const pr = document.querySelectorAll('textarea[name="p_reason"]') as NodeListOf<HTMLTextAreaElement>;
      pr.forEach((t) => { t.value = args.pReason; });

      // Team-activity meeting fields (row index 1 — index 0 is the hidden template row,
      // same convention as item_name[] above).
      if (args.venue) {
        const venues = document.getElementsByName("venue[]") as NodeListOf<HTMLInputElement>;
        if (venues[1]) venues[1].value = args.venue;
      }
      if (args.participants) {
        const participantsEls = document.getElementsByName("participants[]") as NodeListOf<HTMLInputElement | HTMLTextAreaElement>;
        if (participantsEls[1]) participantsEls[1].value = args.participants;
      }
      if (args.purposeMinutes) {
        const purposeEls = document.getElementsByName("purpose[]") as NodeListOf<HTMLInputElement | HTMLTextAreaElement>;
        if (purposeEls[1]) purposeEls[1].value = args.purposeMinutes;
      }
      if (args.meetingBegin) {
        const begins = document.getElementsByName("meeting_begin_date[]") as NodeListOf<HTMLInputElement>;
        if (begins[1]) begins[1].value = args.meetingBegin;
      }
      if (args.meetingEnd) {
        const ends = document.getElementsByName("meeting_end_date[]") as NodeListOf<HTMLInputElement>;
        if (ends[1]) ends[1].value = args.meetingEnd;
      }
    },
    {
      subject, itemName, sellerEn, pReason,
      venue: params.venue || "",
      participants: params.participants || "",
      purposeMinutes: params.purpose_minutes || params.purpose || "",
      meetingBegin: params.meeting_begin || "",
      meetingEnd: params.meeting_end || "",
      notes: params.notes || pReason,
      event: {
        org_name: params.event_name || "",
        dmex_se_cd: params.event_type || "",
        organizer_nm: params.organizer || "",
        edu_start_day: params.event_start || "",
        edu_end_day: params.event_end || "",
        edu_member: params.attendees || "",
      },
    }
  );

  // Step 2: Resolve account code (explicit code wins, then label match, then default 410318)
  let accountSet = false;
  if (params.item_account_code) {
    // Explicit code provided — fetch full list to find matching seq, then inject
    const codes = await accountHelper.fetchAccountCodes(page as any, {
      baseUrl: config.baseUrl,
      budgetType: prefilled.budget_type || "02",
      budgetCode: effectiveBudgetCode,
      approveType: "AppFrm-021",
    });
    const match = codes.find((c) => c.code === params.item_account_code);
    if (match) {
      // Inject directly into the iframe-frame's document
      await frame.evaluate(
        (args: { rowIdx: number; account: { seq: string; code: string; label: string } }) => {
          const acStr = document.getElementsByName("account_str[]") as NodeListOf<HTMLInputElement>;
          const acCode = document.getElementsByName("account_code[]") as NodeListOf<HTMLInputElement>;
          const acSeq = document.getElementsByName("account_seq[]") as NodeListOf<HTMLInputElement>;
          const msSeq = document.getElementsByName("milestone_seq[]") as NodeListOf<HTMLInputElement>;
          const msChk = document.getElementsByName("milestone_check") as NodeListOf<HTMLInputElement>;
          if (acStr[args.rowIdx]) acStr[args.rowIdx].value = `[${args.account.code}] ${args.account.label}`;
          if (acCode[args.rowIdx]) acCode[args.rowIdx].value = args.account.code;
          if (acSeq[args.rowIdx]) acSeq[args.rowIdx].value = args.account.seq;
          if (msSeq[args.rowIdx]) msSeq[args.rowIdx].value = "";
          if (msChk[args.rowIdx]) msChk[args.rowIdx].value = "-";
        },
        { rowIdx: 1, account: match }
      );
      accountSet = true;
    }
  }
  if (!accountSet && params.account_code_label) {
    const codes = await accountHelper.fetchAccountCodes(page as any, {
      baseUrl: config.baseUrl,
      budgetType: prefilled.budget_type || "02",
      budgetCode: effectiveBudgetCode,
      approveType: "AppFrm-021",
    });
    const labelLower = String(params.account_code_label).toLowerCase();
    const match = codes.find((c) => c.label.toLowerCase().includes(labelLower));
    if (match) {
      await frame.evaluate(
        (args: { rowIdx: number; account: { seq: string; code: string; label: string } }) => {
          const acStr = document.getElementsByName("account_str[]") as NodeListOf<HTMLInputElement>;
          const acCode = document.getElementsByName("account_code[]") as NodeListOf<HTMLInputElement>;
          const acSeq = document.getElementsByName("account_seq[]") as NodeListOf<HTMLInputElement>;
          const msSeq = document.getElementsByName("milestone_seq[]") as NodeListOf<HTMLInputElement>;
          const msChk = document.getElementsByName("milestone_check") as NodeListOf<HTMLInputElement>;
          if (acStr[args.rowIdx]) acStr[args.rowIdx].value = `[${args.account.code}] ${args.account.label}`;
          if (acCode[args.rowIdx]) acCode[args.rowIdx].value = args.account.code;
          if (acSeq[args.rowIdx]) acSeq[args.rowIdx].value = args.account.seq;
          if (msSeq[args.rowIdx]) msSeq[args.rowIdx].value = "";
          if (msChk[args.rowIdx]) msChk[args.rowIdx].value = "-";
        },
        { rowIdx: 1, account: match }
      );
      accountSet = true;
    }
  }
  if (!accountSet) {
    return textResult({
      error: true,
      code: "ACCOUNT_CODE_REQUIRED",
      message: "card_expense_rd: provide item_account_code (e.g. '410318') or account_code_label (e.g. 'IT Software'). Use ipk_inspect_form or ./pr_account_sel.php to list valid codes for the budget.",
    });
  }

  // Step 2b: Do what the account picker's Check_Item does for meeting accounts - clear and
  // hide item_name/item_desc, show the meeting rows. Injecting the account directly skips it,
  // and a meeting row that still carries item_name is filed as a plain item.
  const filedAccount: string = await frame.evaluate(() => {
    const el = document.getElementsByName("account_code[]")[1] as HTMLInputElement | undefined;
    return el ? el.value : "";
  });
  if (isMeetingAccount(filedAccount)) {
    await frame.evaluate(() => {
      for (const n of ["item_name[]", "item_desc[]"]) {
        const el = document.getElementsByName(n)[1] as HTMLInputElement | undefined;
        if (el) { el.value = ""; el.style.display = "none"; }
      }
      // Live DOM: er_trN has 35 elements (no template row) while venue[]/item_name[] have 36
      // (index 0 is the template), so er_trN[0] goes with inputs [1] - as Check_Item does.
      for (const n of ["er_tr1", "er_tr2", "er_tr3", "er_tr4", "er_tr5", "er_tr6", "er_tr7", "er_tr8"]) {
        const row = document.getElementsByName(n)[0] as HTMLElement | undefined;
        if (row) row.style.display = "";
      }
    });
  }

  // Step 2b-ii: Do what the account picker's Check_Item does for the Overtime Meals
  // account (412103) - show #overtime_info and fill it, as the time/member popups would.
  // Attendees default to the logged-in writer (precedent doc 297084 carries just the
  // writer's own name); item_name is left as-is for 412103 (unlike meeting accounts).
  if (isOvertimeAccount(filedAccount)) {
    const userInfo = _sessionManager.getUserInfo();
    const ovMember = userInfo?.name || "";
    const ovMemberId = userInfo?.username || "";
    await frame.evaluate(
      (args: { begin: string; end: string; purpose: string; member: string; memberId: string }) => {
        const info = document.getElementById("overtime_info") as HTMLElement | null;
        if (info) info.style.display = "";
        const begin = document.getElementById("overtime_start_day") as HTMLInputElement | null;
        if (begin) begin.value = args.begin;
        const end = document.getElementById("overtime_end_day") as HTMLInputElement | null;
        if (end) end.value = args.end;
        const member = document.getElementById("ov_member") as HTMLInputElement | null;
        if (member) member.value = args.member;
        const memberId = document.getElementById("ov_member_id") as HTMLInputElement | null;
        if (memberId) memberId.value = args.memberId;
        const purpose = document.getElementById("ov_purpose") as HTMLInputElement | null;
        if (purpose) purpose.value = args.purpose;
      },
      {
        begin: params.overtime_begin || "",
        end: params.overtime_end || "",
        purpose: params.overtime_purpose || "",
        member: ovMember,
        memberId: ovMemberId,
      }
    );
  }

  // Step 2b-iii: the form splits total/11 into VAT on every card row; overseas IT
  // subscriptions carry none (rules/public/AppFrm-021.json conditional, precedent 300654).
  if (isOverseasItSubscription(itemName)) {
    // Amount excl. VAT is its own field (item_amount_ral1[]) and keeps the form's 10/11
    // split unless set too: drafts 302242-302244 (2026-10-26) showed 247,394 / 0 / 272,133.
    await frame.evaluate(() => {
      const vat = document.getElementsByName("item_amount_vat[]")[1] as HTMLInputElement | undefined;
      const total = document.getElementsByName("item_amount[]")[1] as HTMLInputElement | undefined;
      const excl = document.getElementsByName("item_amount_ral1[]")[1] as HTMLInputElement | undefined;
      if (vat) vat.value = "0";
      if (excl && total) excl.value = total.value;
    });
  }

  // Step 2c: Attachment kind/attestation review (P1). Runs on the RESOLVED account
  // (filedAccount, just set above) so it sees what the document will actually carry,
  // and before any upload - dry_run reaches this too, since dry_run returns later, at the
  // existing dry_run branch below.
  const labeledAttachments: AttachmentInput[] = Array.isArray(params.attachments) ? params.attachments : [];
  const legacyAttachmentPaths: string[] = Array.isArray(params.attachment_paths)
    ? params.attachment_paths
    : params.attachment_path
      ? [params.attachment_path]
      : [];
  // RunPod's filename-matched 4-file rule stays in org-policy.ts's VENDOR_ATTACHMENTS_REQUIRED
  // (unchanged, runs earlier at the pre-navigation checkOrgPolicy dispatch). This review only
  // covers accounts keyed by the resolved account code (e.g. 410306).
  const attachmentReview = reviewAttachments({
    accountCode: filedAccount,
    attachments: labeledAttachments,
    legacyPaths: labeledAttachments.length === 0 ? legacyAttachmentPaths : [],
    eventStart: params.event_start,
    eventEnd: params.event_end,
    totalAmount: prefilled.amount ? Number(prefilled.amount) : undefined,
    issuerName: params.organizer || params.seller_en || prefilled.vender_kor || undefined,
    exceptions: params.attestation_exception as AttestationException[] | undefined,
  });
  audit({
    action: "attachment_review",
    field: "card_expense_rd",
    ok: attachmentReview.blocks.length === 0,
    value: JSON.stringify({ blocks: attachmentReview.blocks, warnings: attachmentReview.warnings, flagged: attachmentReview.flagged, records: attachmentReview.auditRecords }),
  });
  if (attachmentReview.blocks.length > 0) {
    return textResult({
      error: true,
      code: "ATTACHMENT_REVIEW_BLOCKED",
      message: attachmentReview.blocks.join("\n"),
      blocks: attachmentReview.blocks,
      warnings: attachmentReview.warnings,
    });
  }

  // Step 3: Attach file(s)
  const filePaths: string[] = labeledAttachments.length > 0
    ? labeledAttachments.map((a) => a.path)
    : legacyAttachmentPaths;
  if (filePaths.length === 0) {
    return textResult({
      error: true,
      code: "ATTACHMENT_REQUIRED",
      message: "card_expense_rd requires at least one attachment_path or attachment_paths[]. The form alerts 'Please attach at least one file.' on submit.",
    });
  }
  // Validate every path before any upload. attachmentHelper.attachFiles only checks
  // existence, so the allowlist must be enforced here or attachment_paths[] bypasses it.
  for (const fp of filePaths) {
    const pathErr = validateAttachmentPath(fp);
    if (pathErr) {
      return textResult({ error: true, code: "INVALID_ATTACHMENT", message: `${fp}: ${pathErr}` });
    }
  }
  // Set file_attach_cnt = N then upload N files into doc_attach_file[]
  const attachResult = await attachmentHelper.attachFiles(frame, filePaths);
  await page.waitForTimeout(500);

  // dry_run: AppFrm-021 has no real draft state, so its own preview IS the no-save path
  // ("card_expense_rd's existing preview can be the same path") - route there directly,
  // since dry_run never refuses on a field-rule block (previewCardExpenseRD's
  // network-cut guarantee is the same one, or stronger, than buildDryRunPreview's
  // elsewhere). The field-rules check itself still has to run BEFORE previewCardExpenseRD
  // is called: that function unloads the form to about:blank once it's done (see its own
  // comment), so the frame is gone by the time this function would otherwise reach the
  // refusal check below. Without this, a dry_run looked clean while the same values were
  // blocked on the very next (non-dry_run) call - 2026-10-23, item_desc[] 'Kyuwon Shim'
  // != 'none' only surfaced after dry_run.
  if (params.dry_run) {
    const dryRunFieldRuleResult = (await checkFieldRulesRaw(frame, "card_expense_rd")) ?? { blocks: [], warnings: [] };
    const preview = await previewCardExpenseRD(page, frame, config, { subject, effectiveBudgetCode, attachResult, fileCount: filePaths.length });
    const parsed = JSON.parse(preview.content[0].text);
    if (parsed.data) {
      parsed.data.dry_run = true;
      parsed.data.field_rule_result = dryRunFieldRuleResult;
    } else {
      // previewCardExpenseRD errored (no `data`) - still surface the field-rule check
      // that already ran, so a dry_run error result doesn't silently drop it.
      parsed.field_rule_result = dryRunFieldRuleResult;
    }
    return textResult(parsed);
  }

  // Per-field rulebooks (rules/public/AppFrm-021.json) against the form's own fields,
  // right before the preview-or-submit branch - see checkFieldRulesAgainstForm. Checked
  // even in preview (draft) mode: AppFrm-021 has no real draft state, so preview is the
  // only chance to catch this before the "submit" branch actually files the document.
  const cardRdRuleRefusal = await checkFieldRulesAgainstForm(frame, "card_expense_rd");
  if (cardRdRuleRefusal) {
    return textResult({
      error: true,
      ...cardRdRuleRefusal,
      field_rule_result: { blocks: cardRdRuleRefusal.violations, warnings: [] },
    });
  }

  // Step 4: run the form's own Check_Form_Request('insert') - preview, or (one authorized
  // transaction at a time) the form's own [Draft] flow.
  //
  // A real save through the [Draft] flow submitted doc 302098 for approval on 2026-10-23
  // (src/forms/card-er.ts notes doc 301323, where mode1='draft' was ignored the same way),
  // so allow_card_er_save is refused unless a person has authorized THIS card transaction
  // in ~/.config/ipk-browser-mcp/card-er-draft-authorizations.json (appr_no + trseq). The
  // entry is consumed before anything is clicked: one entry, at most one save.
  if (mode === "draft" && params.allow_card_er_save === true) {
    // L2: the H2 baseline (row 1 as the handler left it) is read BEFORE the one-time
    // authorization is consumed below, and an unreadable baseline refuses here - the
    // pre-submit recheck would refuse it anyway, after the authorization was spent.
    const expectedAmounts = await frame.evaluate(readCardErAmounts).catch(() => null);
    const baselineNumeric = (v: string) => /^-?[\d,]+(\.\d+)?$/.test(String(v ?? "").trim());
    if (!expectedAmounts || ![expectedAmounts.total, expectedAmounts.vat, expectedAmounts.excl].every(baselineNumeric)) {
      return textResult({
        error: true,
        code: "PRE_SUBMIT_CHECK_FAILED",
        message:
          `Row 1's amounts could not be read as numbers before saving (${JSON.stringify(expectedAmounts)}), ` +
          "so the save was refused. The authorization was not consumed; nothing was clicked and nothing was filed.",
      });
    }
    const authFile = cardErAuthorizationPath();
    let authorization: CardErDraftAuthorization | null = null;
    try {
      authorization = consumeCardErDraftAuthorization(params.appr_no, params.trseq, authFile);
    } catch (err) {
      return textResult({
        error: true,
        code: "CARD_ER_SAVE_REFUSED",
        message:
          `The authorization for appr_no ${params.appr_no} could not be consumed (${err instanceof Error ? err.message : String(err)}), ` +
          "so the save was refused. Nothing was clicked and nothing was filed.",
      });
    }
    if (!authorization) {
      return textResult({
        error: true,
        code: "CARD_ER_SAVE_REFUSED",
        message:
          `allow_card_er_save is refused without a one-time authorization for this card transaction: ${authFile} ` +
          `has no entry "${params.appr_no}" with trseq "${params.trseq}". A person adds ` +
          '{ "<appr_no>": { "trseq": "<trseq>", "authorized_at": "<ISO>", "note": "..." } } to that file; the tool ' +
          "consumes the entry before clicking, so each entry allows one save attempt. The [Draft] path submitted doc " +
          "302098 for approval on 2026-10-23 instead of saving a draft and may do so again. Without an authorization, " +
          "run dry_run=true, review the screenshot, then press [Draft] in the browser yourself. Nothing was saved.",
      });
    }
    audit({ action: "draft_save", code: "AUTHORIZATION_CONSUMED", field: "card_expense_rd", mode: "draft", value: JSON.stringify({ appr_no: String(params.appr_no), ...authorization }), ok: true });
    // H2: re-check row 1's total/VAT/excl. VAT right before submit_form() in the budget
    // popup - without this, nothing on the create path re-reads what the handler just
    // filled, so a page script changing an amount between here and the click would be
    // filed unnoticed. expectedAmounts is the baseline captured above, before the
    // authorization was consumed (L2).
    return await saveCardExpenseRDDraft(page, frame, config, { subject, effectiveBudgetCode, attachResult, fileCount: filePaths.length }, {
      mode1: "draft",
      runner: runCheckFormRequest,
      preSubmitCheck: async () => {
        if (!expectedAmounts) return { ok: false, message: "the opener's row 1 amounts could not be read right after filling, so they cannot be re-checked before submit" };
        const now = await frame.evaluate(readCardErAmounts).catch(() => null);
        if (!now) return { ok: false, message: "the opener's row 1 amounts could not be re-read right before submit" };
        // L1: a field read back empty or non-numeric must never be treated as 0 - that would
        // let a page that stopped rendering these fields (or a value it could not parse)
        // "match" by accident instead of refusing.
        const isNumeric = (v: string) => /^-?[\d,]+(\.\d+)?$/.test(String(v ?? "").trim());
        const fields: [string, string, string][] = [
          ["total", now.total, expectedAmounts.total],
          ["VAT", now.vat, expectedAmounts.vat],
          ["excl. VAT", now.excl, expectedAmounts.excl],
        ];
        for (const [label, nowVal, expVal] of fields) {
          if (!isNumeric(nowVal) || !isNumeric(expVal)) {
            return {
              ok: false,
              message: `${label} is empty or not a number right before submit (opener now '${nowVal}', filled '${expVal}') - refusing rather than treating a missing/unreadable field as 0`,
            };
          }
        }
        const num = (v: string) => Number(String(v).replace(/,/g, ""));
        if (num(now.total) !== num(expectedAmounts.total) || num(now.vat) !== num(expectedAmounts.vat) || num(now.excl) !== num(expectedAmounts.excl)) {
          return {
            ok: false,
            message: `the opener now shows total ${now.total} / VAT ${now.vat} / excl. VAT ${now.excl}, not total ${expectedAmounts.total} / VAT ${expectedAmounts.vat} / excl. VAT ${expectedAmounts.excl} as filled`,
          };
        }
        return { ok: true };
      },
    });
  }
  if (mode === "draft") {
    return await previewCardExpenseRD(page, frame, config, { subject, effectiveBudgetCode, attachResult, fileCount: filePaths.length });
  }

  // Second layer behind org-policy's CARD_ER_NO_SUBMIT: the request (submit) branch that
  // used to live here was removed on 2026-10-23 (doc 302098). This tool never files a card ER.
  return textResult({
    error: true,
    code: "CARD_ER_NO_SUBMIT",
    message: "card_expense_rd is preview-only in this tool: run dry_run=true, review the screenshot, and press [Draft]/[Request] in the browser yourself. Nothing was filed.",
  });
}


/** What one Check_Form_Request run left behind (window.__ipkCardEr in the form frame). */
export interface CardErRun {
  alerts: string[];
  confirms: string[];
  confirmButtons: string[];
  pressed: string | null;
  opens: string[];
  submits: { action: string; target: string; entries: [string, string][] }[];
  jquery: boolean;
  pageError: string | null;
}

/**
 * Runs in the form frame. Stubs what Check_Form_Request reaches for:
 *  - alert / $.alert: recorded (they are the form's validation messages);
 *  - $.confirm (jquery-confirm, the "Evidence Check" modal): presses "Next", or the first
 *    button that is not Cancel/Close/No. Handles `buttons: { Next: fn }`,
 *    `buttons: { x: { text, action } }` and the older `{ confirm: fn }` shape;
 *  - preview only: window.open returns a dummy, form submit/requestSubmit and the submit
 *    event are captured as FormData instead of sent, and a native confirm() is answered
 *    true (recorded; nothing can be sent anyway).
 * The stubs stay in place after the run, so a late page-side submit is still captured.
 */
export function installCardErStubs(preview: boolean): void {
  const w = window as any;
  const st: any = { alerts: [], confirms: [], confirmButtons: [], pressed: null, opens: [], submits: [], jquery: false, pageError: null };
  w.__ipkCardEr = st;
  const text = (v: any) => String(v ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  w.alert = (msg: any) => { st.alerts.push(text(msg)); };
  const nativeConfirm = w.confirm;
  w.confirm = (msg: any) => {
    st.confirms.push(text(msg));
    return preview ? true : nativeConfirm.call(w, msg);
  };
  const dummy = { close: () => {}, open: () => {}, toggle: () => {}, setContent: () => {}, setTitle: () => {}, $content: null, buttons: {} };
  const pressConfirm = (opts: any) => {
    const buttons = opts && typeof opts === "object" ? opts.buttons : null;
    if (buttons && typeof buttons === "object") {
      const entries = Object.keys(buttons).map((k) => {
        const v = buttons[k];
        const label = v && typeof v === "object" && v.text ? text(v.text) : k;
        const fn = typeof v === "function" ? v : v && typeof v.action === "function" ? v.action : null;
        return { label, fn };
      });
      st.confirmButtons = entries.map((e) => e.label);
      // A real save answers only the form's "Notice! Evidence Check!" modal; any other
      // $.confirm (e.g. a future "Request approval?") is recorded and left unanswered.
      if (!preview && !/evidence check/i.test(text(opts.title))) return dummy;
      const pick =entries.find((e) => /^\s*next\s*$/i.test(e.label)) || entries.find((e) => !/cancel|close|^\s*no\s*$/i.test(e.label));
      if (pick && pick.fn) {
        st.pressed = pick.label;
        pick.fn.call(dummy);
      }
    } else if (opts && typeof opts.confirm === "function") {
      st.confirmButtons = [text(opts.confirmButton || "confirm")];
      if (!preview && !/evidence check/i.test(text(opts.title))) return dummy;
      st.pressed = st.confirmButtons[0];
      opts.confirm.call(dummy);
    }
    return dummy;
  };
  const jqAlert = (opts: any) => {
    st.alerts.push(text(opts && typeof opts === "object" ? opts.content || opts.title : opts));
    return dummy;
  };
  for (const jq of [w.jQuery, w.$]) {
    if (jq && (typeof jq === "function" || typeof jq === "object")) {
      st.jquery = true;
      jq.confirm = pressConfirm;
      jq.alert = jqAlert;
    }
  }
  if (!preview) return;
  w.open = (url: any, name: any) => {
    st.opens.push(String(name || url || ""));
    return { closed: false, close: () => {}, focus: () => {}, document: { write: () => {}, close: () => {} }, location: {} };
  };
  const capture = function (this: HTMLFormElement) {
    const entries: [string, string][] = [];
    new FormData(this).forEach((v, k) => entries.push([k, typeof v === "string" ? v : `file:${(v as File).name}`]));
    st.submits.push({ action: this.getAttribute("action") || "", target: this.getAttribute("target") || "", entries });
  };
  HTMLFormElement.prototype.submit = capture;
  HTMLFormElement.prototype.requestSubmit = capture as any;
  const f = (document as any).form1;
  if (f) {
    try { f.submit = capture; } catch { /* a control named "submit" shadows it; the prototype covers it */ }
  }
  document.addEventListener("submit", (e) => {
    e.preventDefault();
    capture.call(e.target as HTMLFormElement);
  }, true);
}

/** Runs in the form frame after installCardErStubs: the page's own [ Request ] handler. */
export function runCheckFormRequest(): CardErRun {
  const w = window as any;
  const st = w.__ipkCardEr;
  try {
    if (typeof w.Check_Form_Request !== "function") throw new Error("Check_Form_Request is not defined on this page");
    w.Check_Form_Request("insert");
  } catch (err) {
    st.pageError = err instanceof Error ? err.message : String(err);
  }
  return JSON.parse(JSON.stringify(st));
}

/**
 * Runs in the form frame: the values of every mode1 element. document.all('mode1') - what
 * the form's own [Draft] link writes - matches by id or name, so both are collected.
 */
export function readCardErMode1(): string[] {
  const els = new Set<Element>(Array.from(document.getElementsByName("mode1")));
  const byId = document.getElementById("mode1");
  if (byId) els.add(byId);
  return Array.from(els).map((el) => String((el as HTMLInputElement).value ?? ""));
}

/**
 * Runs in the form frame: what the [Draft] link does before Check_Form_Request -
 * document.all('mode1').value='draft' - but only when exactly one mode1 element exists.
 * Returns the values read back afterwards.
 */
export function setCardErDraftMode1(value: string = "draft"): string[] {
  const els = new Set<Element>(Array.from(document.getElementsByName("mode1")));
  const byId = document.getElementById("mode1");
  if (byId) els.add(byId);
  const list = Array.from(els) as HTMLInputElement[];
  if (list.length === 1) list[0].value = value;
  return list.map((el) => String(el.value ?? ""));
}

/** Row 1's total/VAT/excl. VAT (item_amount[]/item_amount_vat[]/item_amount_ral1[], index 1 -
 *  same fields and indexing as EditRowState in ipk-card-er-fix-vat.ts), for the H2 pre-submit
 *  recheck on the card_expense_rd create path. */
export function readCardErAmounts(): { total: string; vat: string; excl: string } {
  const at = (n: string) => document.getElementsByName(n)[1] as HTMLInputElement | undefined;
  return {
    total: at("item_amount[]")?.value ?? "",
    vat: at("item_amount_vat[]")?.value ?? "",
    excl: at("item_amount_ral1[]")?.value ?? "",
  };
}

/**
 * The draft_only=true path for card_expense_rd. The form is already filled; this runs its
 * own validation with nothing able to leave the browser, and reports what it would file.
 *
 * Two layers keep it from saving:
 *  1. Playwright routes (page and context, so a popup is covered too) abort every request
 *     isPreviewBlockedRequest() flags - any non-GET, and budget_check_er / document_write /
 *     doc_approve whatever the method - for the whole run.
 *  2. In the frame, submit and window.open are stubbed to capture (installCardErStubs).
 */
async function previewCardExpenseRD(
  page: any,
  frame: any,
  config: Config,
  ctx: { subject: string; effectiveBudgetCode: string | null; attachResult: { attached: number; skipped: unknown[] }; fileCount: number }
) {
  const blocked: string[] = [];
  const onRoute = (route: any) => {
    const req = route.request();
    if (isPreviewBlockedRequest(req.method(), req.url())) {
      blocked.push(`${req.method()} ${req.url()}`);
      return route.abort();
    }
    return typeof route.fallback === "function" ? route.fallback() : route.continue();
  };
  const context = typeof page.context === "function" ? page.context() : null;
  let run: CardErRun | null = null;
  let runError: string | null = null;
  let screenshot: string | null = null;

  let pageRouted = false;
  let contextRouted = false;
  try {
    await page.route("**/*", onRoute);
    pageRouted = true;
    if (context) {
      await context.route("**/*", onRoute);
      contextRouted = true;
    }
    try {
      await frame.evaluate(installCardErStubs, true);
      run = await frame.evaluate(runCheckFormRequest);
      // Let any deferred page-side submit fire while the network is still cut.
      await page.waitForTimeout(1500);
      run = await frame.evaluate(() => JSON.parse(JSON.stringify((window as any).__ipkCardEr)));
    } catch (err) {
      runError = err instanceof Error ? err.message : String(err);
    }
    try {
      fs.mkdirSync(config.screenshotDir, { recursive: true, mode: 0o700 });
      const file = path.join(config.screenshotDir, `card-er-preview-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
      // The form scrolls inside the main_menu frame, so fullPage alone cuts off the item
      // rows. Stretch the viewport for the shot so the frame lays out at full height.
      const vp = page.viewportSize();
      try {
        if (vp) await page.setViewportSize({ width: vp.width, height: 4000 });
        await page.screenshot({ path: file, fullPage: true });
      } finally {
        if (vp) await page.setViewportSize(vp);
      }
      screenshot = file;
    } catch {
      // a preview without a screenshot is still a preview
    }
  } finally {
    // Unload the form while the network is still cut, so none of its timers or pending
    // loads can fire once the routes are gone.
    await page.goto("about:blank").catch(() => {});
    if (pageRouted) await page.unroute("**/*", onRoute).catch(() => {});
    if (contextRouted) await context.unroute("**/*", onRoute).catch(() => {});
  }

  const alerts = run?.alerts ?? [];
  const submits = run?.submits ?? [];
  const lastSubmit = submits.length > 0 ? submits[submits.length - 1] : null;
  const captured = lastSubmit ? summarizeCapturedForm(lastSubmit.entries) : null;
  const pageError = runError ?? run?.pageError ?? null;
  const wouldSubmit = alerts.length === 0 && !pageError && submits.length > 0;
  const capturedSubject = typeof captured?.subject === "string" ? captured.subject : null;

  audit({ action: "refusal", code: "CARD_ER_PREVIEW_ONLY", field: "card_expense_rd", ok: true });

  return textResult({
    error: false,
    data: {
      success: false,
      saved: false,
      mode: "preview",
      formType: "card_expense_rd",
      docId: null,
      would_submit: wouldSubmit,
      validation_alerts: alerts,
      page_error: pageError,
      message:
        "AppFrm-021 card ER is preview-only in this tool — it is never saved or submitted here. " +
        "The form has its own [Draft] button (saves to the person's own drafts — server behaviour still being verified) and [Request] button (submits). " +
        "Nothing was saved. Review the preview; the person presses [Draft] or [Request] themselves." +
        (alerts.length > 0 ? ` The form's own validation refused it: ${alerts.join(" / ")}` : "") +
        (!wouldSubmit && alerts.length === 0 ? ` The form did not reach its submit${pageError ? ` (${pageError})` : ""}.` : ""),
      subject_filled: ctx.subject,
      subject_as_form_would_file: capturedSubject,
      subject_double_prefix: capturedSubject !== null && capturedSubject !== normalizeCardSubject(capturedSubject),
      budgetCode: ctx.effectiveBudgetCode,
      captured,
      captured_action: lastSubmit ? lastSubmit.action : null,
      confirm: { jquery_found: run?.jquery ?? false, buttons: run?.confirmButtons ?? [], pressed: run?.pressed ?? null },
      native_confirms: run?.confirms ?? [],
      blocked_requests: blocked,
      attached: ctx.attachResult.attached,
      skipped_attachments: ctx.attachResult.skipped,
      attachment_note: `${ctx.attachResult.attached}/${ctx.fileCount} files set on the form's file inputs; none were uploaded (uploads happen only when the form is filed).`,
      screenshot,
    },
  });
}

/**
 * allow_card_er_save with a consumed one-time authorization (card-er-authorization.ts): the
 * form's own [Draft] link - mode1='draft', then Check_Form_Request('insert') - with only the
 * "Evidence Check" modal answered (Next), then the budget_check_er popup's own submit_form().
 * Whether the server keeps mode1='draft' as a draft is UNVERIFIED (docs 301323 and 302098
 * were filed for approval), so the outcome is read back from document_view afterwards and
 * reported as it is: SUBMITTED_NOT_DRAFT, DRAFT_SAVED or DRAFT_NOT_CONFIRMED.
 *
 * mode1 is checked twice: read back right after it is set (else nothing is clicked), and
 * re-read from the opener frame inside the popup right before submit_form() (else the popup
 * is closed and submit_form() is never called).
 *
 * `flow` lets ipk_card_er_fix_vat reuse this for an existing draft's Edit page, whose own
 * [Save] is fn_Edit_Check('update','drafts') - mode1='drafts', not 'draft' - and whose
 * outcome is read back by its own `finish` (the doc_id is known up front).
 */
export async function saveCardExpenseRDDraft(
  page: any,
  frame: any,
  config: Config,
  ctx: { subject: string; effectiveBudgetCode: string | null; attachResult: { attached: number; skipped: unknown[] }; fileCount: number },
  flow: {
    mode1: string;
    runner: () => CardErRun;
    finish?: (subject: string) => Promise<any>;
    /** Re-checked on the opener right before submit_form(); ok:false refuses without clicking. */
    preSubmitCheck?: () => Promise<{ ok: boolean; message?: string }>;
  } = { mode1: "draft", runner: runCheckFormRequest }
) {
  const { subject } = ctx;
  const consumedNote = "The one-time authorization was consumed; add a new entry before trying again.";
  const want = flow.mode1;

  const mode1Before: string[] = await frame.evaluate(setCardErDraftMode1, want).catch(() => []);
  if (mode1Before.length !== 1 || mode1Before[0] !== want) {
    audit({ action: "refusal", code: "DRAFT_MODE_NOT_SET", field: "mode1", value: JSON.stringify(mode1Before), ok: false });
    return textResult({
      error: true,
      code: "DRAFT_MODE_NOT_SET",
      message:
        `mode1 could not be set to '${want}' (found ${mode1Before.length} mode1 element(s): ${JSON.stringify(mode1Before)}), ` +
        `so Check_Form_Request was not run. Nothing was filed. ${consumedNote}`,
      mode1: mode1Before,
    });
  }

  const popupState = {
    aborted: false,
    submitAttempted: false,
    submitted: false,
    subjectFixed: null as string | null,
    refusals: [] as string[],
    modeNotDraft: null as string[] | null,
    preSubmitFailed: null as string | null,
    error: null as string | null,
  };
  // Native dialogs (alert/confirm) are caught from the moment a page exists - the context
  // "page" event fires before the popup's scripts run - and dismissed; any one is a refusal.
  const dialogs = new Map<any, string[]>();
  const watchDialogs = (p: any) => {
    if (!p || dialogs.has(p)) return;
    const msgs: string[] = [];
    dialogs.set(p, msgs);
    p.on?.("dialog", (d: any) => {
      msgs.push(String(d.message?.() ?? ""));
      Promise.resolve(d.dismiss?.()).catch(() => {});
    });
  };
  const context = typeof page.context === "function" ? page.context() : null;
  context?.on?.("page", watchDialogs);
  // Awaited with waitForEvent, not a free-standing listener: a popup that shows up after
  // this returns has nothing left to call submit_form() on it.
  const popupWait: Promise<any> = page.waitForEvent("popup", { timeout: 25000 }).catch(() => {
    popupState.aborted = true;
    return null;
  });

  const handlePopup = async (pop: any) => {
    watchDialogs(pop);
    const close = () => pop.close().catch(() => {});
    try {
      await pop.waitForLoadState("networkidle", { timeout: 15000 });
      await pop.waitForTimeout(1500);
      if (popupState.aborted) return;
      // Only the form's own budget check window may be filed from (review 2026-10-26).
      if (!/budget_check_er/i.test(String(pop.url()))) {
        popupState.aborted = true;
        popupState.refusals = [`unexpected popup ${String(pop.url())}`];
        await close();
        return;
      }
      const body: string = await pop.evaluate(() => (document.body ? document.body.innerText : ""));
      const found = [...(dialogs.get(pop) ?? []), ...budgetPopupRefusals(body)];
      if (found.length > 0) {
        popupState.refusals = found;
        return await close();
      }
      // The page prefixes "[Card] " itself when pay_kind is 01; keep exactly one.
      const current: string = await frame.evaluate(() => {
        const el = document.querySelector('input[name="subject"]') as HTMLInputElement | null;
        return el ? el.value : "";
      });
      const fixed = normalizeCardSubject(current);
      if (fixed !== current) {
        await frame.evaluate((v: string) => {
          const el = document.querySelector('input[name="subject"]') as HTMLInputElement | null;
          if (el) el.value = v;
        }, fixed);
        popupState.subjectFixed = fixed;
      }
      const late = dialogs.get(pop) ?? [];
      if (late.length > 0) {
        popupState.refusals = [...late];
        return await close();
      }
      // submit_form() posts the opener's form1 - re-read mode1 there right before it.
      const mode1Now: string[] = await frame.evaluate(readCardErMode1).catch(() => []);
      if (mode1Now.length !== 1 || mode1Now[0] !== want) {
        popupState.modeNotDraft = mode1Now;
        return await close();
      }
      if (flow.preSubmitCheck) {
        const check = await flow.preSubmitCheck();
        if (!check.ok) {
          popupState.preSubmitFailed = check.message ?? "the opener's amounts changed before submit_form() could run";
          return await close();
        }
      }
      if (popupState.aborted) return;
      popupState.submitAttempted = true;
      await pop.evaluate("submit_form()");
      popupState.submitted = true;
      await pop.waitForTimeout(4000);
    } catch (err) {
      // The popup may close itself mid-evaluation once it has posted the form.
      popupState.error = err instanceof Error ? err.message : String(err);
    }
  };

  try {
    let run: CardErRun;
    try {
      await frame.evaluate(installCardErStubs, false);
      run = await frame.evaluate(flow.runner);
    } catch (err) {
      popupState.aborted = true;
      return textResult({
        error: true,
        code: "SUBMIT_FAILED",
        message:
          `card ER save (mode1='${want}') trigger failed: ${err instanceof Error ? err.message : String(err)}. submit_form() was not called. ` +
          `If the page got as far as opening its budget popup, check document lists for "${subject}" before retrying. ${consumedNote}`,
      });
    }
    // No confirmation pressed means the flow is not the one this was built against; nothing
    // is filed rather than letting an unanswered page decide.
    if (run.alerts.length > 0 || run.pageError || !run.pressed) {
      popupState.aborted = true;
      return textResult({
        error: true,
        code: run.alerts.length > 0 ? "SUBMIT_REJECTED" : "SUBMIT_FAILED",
        message: (run.alerts.length > 0
          ? `The form refused the save: ${run.alerts.join(" / ")}. submit_form() was not called; nothing was filed.`
          : `The form did not reach its Evidence Check confirmation${run.pageError ? ` (${run.pageError})` : ""}. submit_form() was not called; nothing was filed.`) +
          ` ${consumedNote}`,
        validation_alerts: run.alerts,
        native_confirms: run.confirms,
        confirm_buttons: run.confirmButtons,
      });
    }

    const pop = await popupWait;
    if (pop && !popupState.aborted) await handlePopup(pop);
  } finally {
    popupState.aborted = true;
    context?.off?.("page", watchDialogs);
  }

  if (popupState.refusals.length > 0) {
    audit({ action: "refusal", code: "BUDGET_CHECK_REFUSED", field: "card_expense_rd", ok: false });
    return textResult({
      error: true,
      code: "BUDGET_CHECK_REFUSED",
      message: `The budget check refused the save: ${popupState.refusals.join(" / ")}. submit_form() was not called and the popup was closed. Nothing was filed. ${consumedNote}`,
      budget_check_messages: popupState.refusals,
    });
  }
  if (popupState.modeNotDraft) {
    audit({ action: "refusal", code: "DRAFT_MODE_NOT_SET", field: "mode1", value: JSON.stringify(popupState.modeNotDraft), ok: false });
    return textResult({
      error: true,
      code: "DRAFT_MODE_NOT_SET",
      message:
        `Right before submit_form(), the form's mode1 was ${JSON.stringify(popupState.modeNotDraft)}, not exactly ['${want}'] - ` +
        `the page changed it after it was set. The popup was closed and submit_form() was not called. Nothing was filed. ${consumedNote}`,
      mode1: popupState.modeNotDraft,
    });
  }
  if (popupState.preSubmitFailed) {
    audit({ action: "refusal", code: "PRE_SUBMIT_CHECK_FAILED", field: "card_expense_rd", ok: false });
    return textResult({
      error: true,
      code: "PRE_SUBMIT_CHECK_FAILED",
      message: `${popupState.preSubmitFailed}. The popup was closed and submit_form() was not called. Nothing was filed. ${consumedNote}`,
    });
  }
  if (!popupState.submitAttempted) {
    return textResult({
      error: true,
      code: "SUBMIT_FAILED",
      message:
        `The budget_check_er popup ${popupState.error ? `failed (${popupState.error})` : "never appeared"}, so this tool did not call submit_form(). ` +
        `The page ran its own flow up to that popup - check document lists for "${subject}" before retrying. ${consumedNote}`,
    });
  }

  await page.waitForTimeout(2000);
  try {
    await page.waitForLoadState("networkidle", { timeout: 10000 });
  } catch {
    // navigation may have already settled
  }
  if (flow.finish) return await flow.finish(popupState.subjectFixed ?? subject);

  const finalUrl: string = (frame.url && typeof frame.url === "function") ? frame.url() : page.url();
  const m = finalUrl.match(/[?&]doc_id=(\d+)/) || String(page.url?.() ?? "").match(/[?&]doc_id=(\d+)/);
  const docId = m ? m[1] : null;
  return await finishCardErDraftSave(page, frame, config, { ...ctx, subject: popupState.subjectFixed ?? subject, docId, finalUrl });
}

/**
 * After submit_form() ran: read document_view for docId and decide what the save became.
 * SUBMITTED_NOT_DRAFT on any filed-for-approval marker (detectSubmittedOnDocumentView);
 * else DRAFT_SAVED when the doc is in the person's Drafts or at their own turn
 * (type=myapprove); else DRAFT_NOT_CONFIRMED. Every outcome here follows a submit_form()
 * call, so none of them may say "nothing filed". The raw document_view text goes to
 * ~/.cache/ipk-mcp/card-er-location/<docId>/ (local only).
 */
async function finishCardErDraftSave(
  page: any,
  frame: any,
  config: Config,
  args: { docId: string | null; subject: string; finalUrl: string; effectiveBudgetCode: string | null; attachResult: { attached: number; skipped: unknown[] }; fileCount: number }
) {
  const { docId, subject, finalUrl, effectiveBudgetCode, attachResult, fileCount } = args;
  const base = {
    formType: "card_expense_rd",
    subject,
    budgetCode: effectiveBudgetCode,
    finalUrl,
    attached: attachResult.attached,
    skipped_attachments: attachResult.skipped,
  };
  if (!docId) {
    audit({ action: "draft_save", docId: null, mode: "draft", ok: false, code: "DRAFT_NOT_CONFIRMED" });
    return textResult({
      error: true,
      code: "DRAFT_NOT_CONFIRMED",
      message:
        `submit_form() ran but no doc_id could be read from ${finalUrl}. The document may have been filed for approval - ` +
        `check document lists and document_view for "${subject}" before retrying. Do not retry blind.`,
      ...base,
    });
  }

  const origin = new URL(config.baseUrl).origin;
  const viewUrl = `${origin}/Document/document_view.php?doc_id=${docId}&approve_type=AppFrm-021`;
  const cacheDir = path.join(process.env.HOME || "/tmp", ".cache", "ipk-mcp", "card-er-location", docId);
  try {
    let viewText = "";
    try {
      await frame.goto(viewUrl, { waitUntil: "domcontentloaded", timeout: config.navTimeoutMs });
      viewText = String((await frame.evaluate(() => (document.body ? document.body.innerText : ""))) ?? "");
    } catch {
      // viewText stays "" - reported as DRAFT_NOT_CONFIRMED below
    }
    try {
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(cacheDir, "document_view.rawtext.txt"), viewText, "utf8");
    } catch {
      // caching is best-effort - never block reporting the outcome on it
    }

    const markers = detectSubmittedOnDocumentView(viewText);
    if (markers.length > 0) {
      audit({ action: "refusal", code: "SUBMITTED_NOT_DRAFT", docId, mode: "draft", ok: false });
      return textResult({
        error: true,
        code: "SUBMITTED_NOT_DRAFT",
        docId,
        message:
          `doc_id ${docId} was FILED FOR APPROVAL, not saved as a draft: document_view shows ${markers.join(" and ")}. ` +
          "mode1='draft' did not keep it a draft. The tool did not retry and did not repossess it - the person decides " +
          `whether to use [Document Repossess] on ${viewUrl} before an approver acts.`,
        submitted_markers: markers,
        document_view: viewUrl,
        cached_at: cacheDir,
        ...base,
      });
    }
    if (!viewText.trim()) {
      audit({ action: "draft_save", docId, mode: "draft", ok: false, code: "DRAFT_NOT_CONFIRMED" });
      return textResult({
        error: true,
        code: "DRAFT_NOT_CONFIRMED",
        docId,
        message: `submit_form() ran for doc_id ${docId} but its document_view could not be read. It may have been filed for approval - check ${viewUrl} before retrying.`,
        document_view: viewUrl,
        cached_at: cacheDir,
        ...base,
      });
    }

    const foundIn: string[] = [];
    const unreadable: string[] = [];
    for (const type of ["drafts", "myapprove"]) {
      try {
        await page.goto(`${origin}/Document/document_list.php?type=${type}`, { waitUntil: "domcontentloaded", timeout: config.navTimeoutMs });
        await page.waitForTimeout(1000);
        if (listHasDoc(String(await page.content()), docId)) foundIn.push(type);
      } catch {
        unreadable.push(type);
      }
    }

    if (foundIn.length > 0) {
      audit({ action: "draft_save", docId, mode: "draft", confirmed: true, ok: true, code: "DRAFT_SAVED" });
      return textResult({
        error: false,
        data: {
          ...base,
          success: true,
          outcome: "DRAFT_SAVED",
          docId,
          found_in: foundIn,
          document_view: viewUrl,
          cached_at: cacheDir,
          message:
            `doc_id ${docId} saved, not filed: document_view shows no submitted marker, and it is listed in ` +
            `${foundIn.map((t) => `document_list.php?type=${t}`).join(" and ")} (${attachResult.attached}/${fileCount} files attached).`,
        },
      });
    }
    audit({ action: "draft_save", docId, mode: "draft", ok: false, code: "DRAFT_NOT_CONFIRMED" });
    return textResult({
      error: true,
      code: "DRAFT_NOT_CONFIRMED",
      docId,
      message:
        `submit_form() ran for doc_id ${docId}; document_view shows no submitted marker, but the doc is not on the first page of ` +
        `Drafts or the drafter's-turn list (type=myapprove)${unreadable.length ? ` (unreadable: ${unreadable.join(", ")})` : ""}. ` +
        `It may have been filed - check ${viewUrl} before retrying.`,
      document_view: viewUrl,
      cached_at: cacheDir,
      ...base,
    });
  } catch (err) {
    return textResult({
      error: true,
      code: "DRAFT_NOT_CONFIRMED",
      docId,
      message:
        `submit_form() ran for doc_id ${docId}, but checking where it landed failed: ${err instanceof Error ? err.message : String(err)}. ` +
        `It may have been filed for approval - check ${viewUrl} before retrying.`,
      document_view: viewUrl,
      ...base,
    });
  }
}

/** Travel Settlement (AppFrm-054) — domestic travel expense settlement
 *
 * Key mechanism: the parent AppFrm-023 request is linked by opening the write page itself
 * at document_write.php?approve_type=AppFrm-054&p_doc_id=<id> (FORM_NAV_CONFIG.travel_settlement's
 * customUrl, resolved in beforeNavigate) - NOT by writing a sel_travel field, which on a bare
 * page is a plain hidden input with no change handler and can never auto-populate anything.
 * That navigation prefills every amount, budget code, budget_control_no and the request's own
 * verification PDF; only subject is left blank. This handler only verifies the link took and
 * fills whatever the caller explicitly passed, so it never overwrites a prefilled amount.
 */
async function submitTravelSettlement(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request"
) {
  const purpose = params.purpose || "Business travel";
  const subject = params.title || `[Settlement] ${purpose}`;
  const route = TRAVEL_SETTLEMENT_ROUTE.get(params);
  const requestDocId = route?.requestDocId;

  // Read-only verify the parent link took: #p_doc_id must match what customUrl asked for,
  // and the page must actually have prefilled from it (start_date or budget_control_no
  // non-empty). A mismatch or an unprefilled page means the parent was not accepted - the
  // document either does not exist, is not ours, or is not settleable - and carrying on would
  // put an unverified reference on a financial document.
  const linked = await frame.evaluate(() => {
    const pDocId = (document.querySelector('#p_doc_id') as HTMLInputElement | null)?.value ?? "";
    const startDate = (document.querySelector('input[name="start_date"]') as HTMLInputElement | null)?.value ?? "";
    const budgetControlNo = (document.querySelector('input[name="budget_control_no"]') as HTMLInputElement | null)?.value ?? "";
    return { pDocId, prefilled: !!(startDate || budgetControlNo) };
  });
  if (!requestDocId || linked.pDocId !== String(requestDocId) || !linked.prefilled) {
    audit({ action: "refusal", field: "p_doc_id", code: "PARENT_DOC_NOT_ACCEPTED", ok: false });
    throw new Error(
      `PARENT_DOC_NOT_ACCEPTED: expected p_doc_id '${requestDocId}' to prefill this settlement from the approved travel ` +
        `request, but found p_doc_id='${linked.pDocId}' and prefilled=${linked.prefilled}. Check the document number of ` +
        "the approved travel request. Refusing to submit a settlement whose parent is unverified."
    );
  }

  // Only write fields the caller explicitly passed - the parent link above already prefilled
  // amounts, budget code and budget_control_no from the approved request, and overwriting
  // those with defaults would wipe real precedent values with guesses.
  const postSchema: Record<string, TemplateFieldSchema> = {
    subject: { type: "text", dom_name: "subject", required: true },
  };
  const values: Record<string, string> = { subject };
  if (params.budget_control_no !== undefined) {
    postSchema.budget_control_no = { type: "hidden", dom_name: "budget_control_no" };
    values.budget_control_no = String(params.budget_control_no);
  }
  if (params.daily_expense !== undefined) {
    postSchema.daily_fee_total = { type: "text", dom_name: "daily_fee_total" };
    values.daily_fee_total = String(params.daily_expense);
  }
  if (params.transport_fee !== undefined) {
    postSchema.ocar_pay = { type: "text", dom_name: "ocar_pay" };
    values.ocar_pay = String(params.transport_fee);
  }
  if (params.accommodation !== undefined) {
    postSchema.accommodation_fee_total = { type: "text", dom_name: "accommodation_fee_total" };
    values.accommodation_fee_total = String(params.accommodation);
  }
  if (params.food_expense !== undefined) {
    postSchema.food_fee_total = { type: "text", dom_name: "food_fee_total" };
    values.food_fee_total = String(params.food_expense);
  }

  await genericFillForm(frame, postSchema, values);

  // Handle attachment
  if (params.attachment_path) {
    await attachFile(frame, params.attachment_path, slotSelector(params.attachment_slot as TravelDocSlot));
    await page.waitForTimeout(1000);
  }

  await page.waitForTimeout(1000);

  if (params.dry_run) return textResult({ error: false, data: await buildDryRunPreview(page, frame, config, "travel_settlement") });

  // Per-field rulebooks (rules/public/AppFrm-054.json) against the form's own fields,
  // right before the save click - see checkFieldRulesAgainstForm.
  const settlementRuleRefusal = await checkFieldRulesAgainstForm(frame, "travel_settlement");
  if (settlementRuleRefusal) return textResult({ error: true, ...settlementRuleRefusal });

  const warnings: string[] = [];
  if (params.transport_mode?.includes("Own Vehicle") && !params.attachment_path) {
    warnings.push("Own vehicle travel requires 거리.pdf (Naver Maps screenshot) attachment.");
  }
  if (params.toll_fee && params.toll_fee > 0 && !params.attachment_path) {
    warnings.push("Toll fee claimed requires 하이패스 영수증 attachment.");
  }

  const result = await saveTravelSettlement(page, frame, { subject }, mode);
  const payload = JSON.parse(result.content[0].text);
  if (!payload.error) {
    payload.data.parent_doc_id = requestDocId;
    if (warnings.length > 0) payload.data.warning = warnings.join(" | ");
  }
  return textResult(payload);
}

/**
 * AppFrm-054's own [Draft]/[Request] always run Check_Form_Request('insert'), which -
 * regardless of mode1 - ALWAYS opens a budget_frame popup (budget_check_settle.php) and
 * retargets the opener's form1 to it; the opener itself never navigates. The popup's own
 * [Request] button calls submit_form(), which points form1 back at document_write.php and
 * submits it. Without that popup call, nothing is saved - a silent no-op (confirmed live
 * 2026-09-18: doc 300391 only landed in Drafts after submit_form() ran in the popup).
 *
 * Modeled on saveCardExpenseRDDraft's popup contract (mode1 set + re-read right before
 * submit_form(), any dialog is a refusal, never retry), but through budget_check_settle.php
 * instead of budget_check_er.php, with no Evidence Check modal, card stubs, or subject
 * normalization - AppFrm-054 has none of those.
 */
async function saveTravelSettlement(
  page: any,
  frame: any,
  ctx: { subject: string },
  mode: "draft" | "request"
) {
  const { subject } = ctx;
  await setFormMode(frame, mode); // throws if mode1 doesn't read back - same guard every form uses

  const popupState = {
    aborted: false,
    submitAttempted: false,
    submitted: false,
    refusals: [] as string[],
    modeNotDraft: null as string[] | null,
    error: null as string | null,
  };
  // Native dialogs (alert/confirm) are caught from the moment a page exists - the context
  // "page" event fires before the popup's scripts run - and dismissed; any one is a refusal.
  // M-A: `page` is the shared session page, reused by every later form call - its "dialog"
  // handler MUST be removed in finally (page.off), or a later form's own confirm gets
  // silently dismissed by this stale listener. Handlers are kept per-target so each can be
  // unregistered individually (pop.off too, for symmetry, though it is short-lived).
  const dialogs = new Map<any, string[]>();
  const dialogHandlers = new Map<any, (d: any) => void>();
  const watchDialogs = (p: any) => {
    if (!p || dialogs.has(p)) return;
    const msgs: string[] = [];
    dialogs.set(p, msgs);
    const handler = (d: any) => {
      msgs.push(String(d.message?.() ?? ""));
      Promise.resolve(d.dismiss?.()).catch(() => {});
    };
    dialogHandlers.set(p, handler);
    p.on?.("dialog", handler);
  };
  const unwatchDialogs = (p: any) => {
    const handler = dialogHandlers.get(p);
    if (handler) p.off?.("dialog", handler);
    dialogHandlers.delete(p);
  };
  const context = typeof page.context === "function" ? page.context() : null;
  context?.on?.("page", watchDialogs);
  // The opener itself can raise a Check_Form_Request alert before any popup ever opens -
  // watched from the start so that case is reported as a refusal, not read as a 25s
  // "no popup" timeout.
  watchDialogs(page);
  // Awaited with waitForEvent, not a free-standing listener: a popup that shows up after
  // this returns has nothing left to call submit_form() on it.
  const popupWait: Promise<any> = page.waitForEvent("popup", { timeout: 25000 }).catch(() => {
    popupState.aborted = true;
    return null;
  });

  const handlePopup = async (pop: any) => {
    watchDialogs(pop);
    const close = () => pop.close().catch(() => {});
    try {
      await pop.waitForLoadState("networkidle", { timeout: 15000 });
      await pop.waitForTimeout(1000);
      if (popupState.aborted) return;
      // Only the form's own budget check window may be filed from.
      if (!/budget_check_settle/i.test(String(pop.url()))) {
        popupState.aborted = true;
        popupState.refusals = [`unexpected popup ${String(pop.url())}`];
        await close();
        return;
      }
      const body: string = await pop.evaluate(() => (document.body ? document.body.innerText : ""));
      const found = [...(dialogs.get(pop) ?? []), ...budgetPopupRefusals(body)];
      if (found.length > 0) {
        popupState.refusals = found;
        return await close();
      }
      const late = dialogs.get(pop) ?? [];
      if (late.length > 0) {
        popupState.refusals = [...late];
        return await close();
      }
      // submit_form() posts the opener's form1 - re-read mode1 there right before it.
      const mode1Now: string[] = await frame
        .evaluate(() => Array.from(document.getElementsByName("mode1")).map((el: any) => el.value))
        .catch(() => []);
      if (mode1Now.length !== 1 || mode1Now[0] !== mode) {
        popupState.modeNotDraft = mode1Now;
        return await close();
      }
      if (popupState.aborted) return;
      popupState.submitAttempted = true;
      await pop.evaluate("submit_form()");
      popupState.submitted = true;
      await pop.waitForTimeout(3000);
    } catch (err) {
      // The popup may close itself mid-evaluation once it has posted the form.
      popupState.error = err instanceof Error ? err.message : String(err);
    }
  };

  const consumedNote = "Nothing was filed.";
  try {
    try {
      await frame.evaluate(() => (window as any).Check_Form_Request("insert"));
    } catch (err) {
      popupState.aborted = true;
      return textResult({
        error: true,
        code: "SUBMIT_FAILED",
        message:
          `travel settlement save (mode1='${mode}') trigger failed: ${err instanceof Error ? err.message : String(err)}. ` +
          `submit_form() was not called. ${consumedNote}`,
      });
    }
    const pop = await popupWait;
    if (pop && !popupState.aborted) await handlePopup(pop);
  } finally {
    popupState.aborted = true;
    context?.off?.("page", watchDialogs);
    for (const target of dialogs.keys()) unwatchDialogs(target);
  }

  if (popupState.refusals.length > 0) {
    audit({ action: "refusal", code: "BUDGET_CHECK_REFUSED", field: "travel_settlement", ok: false });
    return textResult({
      error: true,
      code: "BUDGET_CHECK_REFUSED",
      message: `The budget check popup refused or did not match: ${popupState.refusals.join(" / ")}. submit_form() was not called and the popup was closed. ${consumedNote}`,
      budget_check_messages: popupState.refusals,
    });
  }
  if (popupState.modeNotDraft) {
    audit({ action: "refusal", code: "DRAFT_MODE_NOT_SET", field: "mode1", value: JSON.stringify(popupState.modeNotDraft), ok: false });
    return textResult({
      error: true,
      code: "DRAFT_MODE_NOT_SET",
      message:
        `Right before submit_form(), mode1 was ${JSON.stringify(popupState.modeNotDraft)}, not exactly ['${mode}'] - ` +
        `the page changed it after it was set. The popup was closed and submit_form() was not called. ${consumedNote}`,
      mode1: popupState.modeNotDraft,
    });
  }
  if (!popupState.submitAttempted) {
    const openerDialogs = dialogs.get(page) ?? [];
    if (openerDialogs.length > 0) {
      audit({ action: "refusal", code: "SUBMIT_REJECTED", field: "travel_settlement", value: openerDialogs.join(" / "), ok: false });
      return textResult({
        error: true,
        code: "SUBMIT_REJECTED",
        message: `The opener refused the save before any popup opened: ${openerDialogs.join(" / ")}. submit_form() was not called. ${consumedNote}`,
      });
    }
    return textResult({
      error: true,
      code: "SUBMIT_UNVERIFIED",
      message:
        `The budget_check_settle popup ${popupState.error ? `failed (${popupState.error})` : "never appeared"}, so this tool did not call submit_form(). ` +
        `Check the Drafts list for "${subject}" before retrying - do not retry blind.`,
    });
  }

  await page.waitForTimeout(1500);
  try {
    await frame.waitForURL("**/document_view.php**", { timeout: 10000 });
  } catch {
    await page.waitForTimeout(2000);
  }
  const frameUrl: string = typeof frame.url === "function" ? frame.url() : "";
  const m = frameUrl.match(/[?&]doc_id=(\d+)/);
  const docId = m ? m[1] : null;
  if (!docId) {
    return textResult({
      error: true,
      code: "SUBMIT_UNVERIFIED",
      message:
        `submit_form() ran in the budget_check_settle popup, but no doc_id could be read from ${frameUrl || "the opener"}. ` +
        `Check the Drafts list for "${subject}" before retrying - do not retry blind.`,
    });
  }
  // Same shape as submitForm's own post-submit audit (iframe-helper.ts): a doc_id came back
  // after submit_form() ran, nothing more - this has not re-read document_view or the
  // Drafts list, so it does not also claim "draft" (mode) as a confirmed outcome.
  audit({ action: "submit", docId, ok: true });
  return textResult({
    error: false,
    data: {
      success: true, docId, mode, formType: "travel_settlement", subject,
      message: docId
        ? `Travel settlement ${mode === "draft" ? "draft saved" : "submitted"} (doc_id: ${docId})`
        : `Travel settlement ${mode} completed`,
    },
  });
}

/** Leave Return (AppFrm-028) — return unused leave days/hours */
async function submitLeaveReturn(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request"
) {
  const originalDoc = params.original_leave_doc || "";
  if (!originalDoc) {
    return textResult({ error: true, code: "MISSING_FIELD", message: "original_leave_doc is required (e.g. ARL-260121-02)" });
  }

  const periodStart = params.start_date || params.period_start || todayStr();
  const periodEnd = params.end_date || params.period_end || periodStart;
  const returnDays = params.return_days ?? 1;
  const returnHours = params.return_hours ?? 0;
  const description = params.description || params.reason || "Leave return";
  const leaveType = params.leave_type || "annual";
  const leaveCode = LEAVE_TYPES[leaveType] || "01";

  // Build return label and subject
  let returnLabel = "";
  if (returnDays > 0 && returnHours > 0) {
    returnLabel = `${returnDays}day(s)/${returnHours}hour(s)`;
  } else if (returnDays > 0) {
    returnLabel = `${returnDays}day(s)`;
  } else {
    returnLabel = `${returnHours}hour(s)`;
  }
  const subject = params.title || `Leave return ${returnLabel} ${originalDoc}`;

  // Use genericFillForm with AppFrm-028 field schema
  const fieldSchema: Record<string, TemplateFieldSchema> = {
    subject: { type: "text", dom_name: "subject", required: true },
    original_leave_doc: { type: "text", dom_name: "original_leave_doc", required: true },
    leave_type: { type: "select", dom_name: "leave_kind[]", required: false },
    period_start: { type: "date", dom_name: "begin_date", required: true },
    period_end: { type: "date", dom_name: "end_date", required: true },
    return_days: { type: "integer", dom_name: "return_days", required: false },
    return_hours: { type: "integer", dom_name: "return_hours", required: false },
    description: { type: "textarea", dom_name: "description", required: false },
  };

  const userData: Record<string, any> = {
    subject,
    original_leave_doc: originalDoc,
    leave_type: leaveCode,
    period_start: periodStart,
    period_end: periodEnd,
    return_days: String(returnDays),
    return_hours: String(returnHours),
    description,
  };

  // Post-fill hook: mirror description to contents1
  const hooks: FillHook[] = [
    {
      trigger: "post_fill",
      fn: async (f: any) => {
        await setFieldValue(f, 'textarea[name="contents1"]', description);
      },
    },
  ];

  await genericFillForm(frame, fieldSchema, userData, hooks);

  await page.waitForTimeout(1000);
  await setFormMode(frame, mode);
  const docId = await submitForm(page, frame);

  return textResult({
    error: false,
    data: {
      success: true, docId, mode, formType: "leave_return", subject,
      message: docId
        ? `Leave return ${mode === "draft" ? "draft saved" : "submitted"} (doc_id: ${docId})`
        : `Leave return ${mode} completed`,
    },
  });
}

/** Seminar/Event Public Disclosure (AppFrm-043) */
async function submitSeminar(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request"
) {
  const userInfo = sessionManager.getUserInfo()!;
  const subject = params.title || params.subject || "";
  if (!subject) {
    return textResult({ error: true, code: "MISSING_FIELD", message: "title is required (title of the seminar/event/publication)" });
  }

  const requester = params.attendees || userInfo.name;
  const disclosurePurpose = params.disclosure_purpose || params.purpose || "";
  const disclosureDate = params.disclosure_date || params.start_date || todayStr();
  const materialDesc = params.material_description || "";
  const conferenceOrJournal = params.conference_or_journal || params.organization || "";

  // Use genericFillForm with AppFrm-043 field schema
  const fieldSchema: Record<string, TemplateFieldSchema> = {
    subject: { type: "text", dom_name: "subject", required: true },
    requester: { type: "text", dom_name: "requester", required: false },
    disclosure_purpose: { type: "textarea", dom_name: "disclosure_purpose", required: false },
    disclosure_date: { type: "date", dom_name: "disclosure_date", required: false },
    material_description: { type: "text", dom_name: "material_description", required: false },
    conference_or_journal: { type: "text", dom_name: "conference_or_journal", required: false },
  };

  const userData: Record<string, any> = {
    subject,
    requester,
    disclosure_purpose: disclosurePurpose,
    disclosure_date: disclosureDate,
    material_description: materialDesc,
    conference_or_journal: conferenceOrJournal,
  };

  // Post-fill hooks: mirror to .validate fields, set radios, check predatory checkbox
  const hooks: FillHook[] = [
    {
      trigger: "post_fill",
      fn: async (f: any) => {
        // Mirror fields to .validate selectors
        await setFieldValue(f, '.validate[name="requester"]', requester);
        await setFieldValue(f, '.validate[name="purpose_field"]', disclosurePurpose);
        await setFieldValue(f, '.validate[name="disclosure_date"]', disclosureDate);
        await setFieldValue(f, '.validate[name="material_description"]', materialDesc);
        await setFieldValue(f, '.validate[name="conference_or_journal"]', conferenceOrJournal);
      },
    },
    {
      trigger: "evaluate",
      fn: async (f: any) => {
        // Radio Q&A fields (Q1-Q5) via parameterized evaluate
        const radioValues: Record<string, string> = {
          patent_filed: params.patent_filed || "",
          patent_planned: params.patent_planned || "",
          material_published: params.material_published || "N",
          collaborator_approval: params.collaborator_approval || "Y",
          contains_confidential: params.contains_confidential || "N",
        };

        await f.evaluate(
          (rv: Record<string, string>) => {
            const radioMap: [string, string][] = [
              ["patent_filed", "Q1"],
              ["patent_planned", "Q2"],
              ["material_published", "Q3"],
              ["collaborator_approval", "Q4"],
              ["contains_confidential", "Q5"],
            ];
            for (const [paramKey, qName] of radioMap) {
              const val = rv[paramKey];
              if (!val) continue;
              const selectors = [
                `input[name="${qName}"][value="${val}"]`,
                `input[name="radio_${qName}"][value="${val}"]`,
                `input[name="chk_${qName}"][value="${val}"]`,
              ];
              for (const sel of selectors) {
                const el = document.querySelector(sel) as HTMLInputElement;
                if (el) { el.checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); break; }
              }
            }
          },
          radioValues
        );

        // Predatory check checkbox (mandatory acknowledgment — always check)
        await f.evaluate(() => {
          const chk = document.querySelector('input[name="chk410306"]') as HTMLInputElement
            || document.querySelector('input[type="checkbox"][name*="chk"]') as HTMLInputElement;
          if (chk && !chk.checked) {
            chk.checked = true;
            chk.dispatchEvent(new Event("change", { bubbles: true }));
          }
        });
      },
    },
  ];

  await genericFillForm(frame, fieldSchema, userData, hooks);

  // Handle attachment
  if (params.attachment_path) {
    await attachFile(frame, params.attachment_path);
    await page.waitForTimeout(1000);
  }

  await page.waitForTimeout(1000);
  await setFormMode(frame, mode);
  const docId = await submitForm(page, frame);

  return textResult({
    error: false,
    data: {
      success: true, docId, mode, formType: "seminar", subject,
      message: docId
        ? `Seminar disclosure ${mode === "draft" ? "draft saved" : "submitted"} (doc_id: ${docId})`
        : `Seminar disclosure ${mode} completed`,
      warning: !params.attachment_path
        ? "No attachment provided. Seminar disclosure forms typically require presentation materials."
        : undefined,
    },
  });
}

/** Overseas Travel Settlement (AppFrm-026) */
async function submitOverseasTravel(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request"
) {
  const userInfo = sessionManager.getUserInfo()!;
  const conferenceName = params.conference_name || params.organization || "";
  const subject = params.title || `[Settlement] ${conferenceName || "Overseas Business Travel"}`;
  const country = params.country || "";
  const purpose = params.purpose || `Attend ${conferenceName}`;
  const travelStart = params.travel_start || params.start_date || todayStr();
  const travelEnd = params.travel_end || params.end_date || travelStart;
  const paymentDate = params.payment_date || todayStr();
  const budgetControlNo = params.budget_control_no || "";
  const corpCardNo = params.corp_card_no || process.env.IPK_CORP_CARD_NO || "";

  // Use genericFillForm for standard text/date fields
  const payrollId = process.env.IPK_PAYROLL_ID || "";
  const travelerStr = payrollId ? `${userInfo.name}(${payrollId})` : userInfo.name;

  const fieldSchema: Record<string, TemplateFieldSchema> = {
    subject: { type: "text", dom_name: "subject", required: true },
    traveler: { type: "text", dom_name: "traveler", required: false },
    budget_control_no: { type: "text", dom_name: "budget_control_no", required: false },
    country: { type: "text", dom_name: "country", required: true },
    conference_name: { type: "text", dom_name: "conference_name", required: false },
    purpose: { type: "textarea", dom_name: "purpose", required: true },
    travel_start: { type: "date", dom_name: "travel_start", required: true },
    travel_end: { type: "date", dom_name: "travel_end", required: true },
    payment_date: { type: "date", dom_name: "payment_date", required: false },
    corp_card_no: { type: "text", dom_name: "corp_card_no", required: false },
    // Expense fields
    transport_fee_total: { type: "number", dom_name: "transport_fee_total", required: false },
    transport_fee_card: { type: "number", dom_name: "transport_fee_card", required: false },
    daily_expense_total: { type: "number", dom_name: "daily_expense_total", required: false },
    daily_expense_cash: { type: "number", dom_name: "daily_expense_cash", required: false },
    accommodation_total: { type: "number", dom_name: "accommodation_total", required: false },
    accommodation_card: { type: "number", dom_name: "accommodation_card", required: false },
    food_expense_total: { type: "number", dom_name: "food_expense_total", required: false },
    food_expense_cash: { type: "number", dom_name: "food_expense_cash", required: false },
    settle_amount: { type: "number", dom_name: "settle_amount", required: false },
    reimbursement: { type: "number", dom_name: "reimbursement", required: false },
    business_materials: { type: "text", dom_name: "business_materials", required: false },
  };

  const userData: Record<string, any> = {
    subject,
    traveler: travelerStr,
    budget_control_no: budgetControlNo,
    country,
    conference_name: conferenceName,
    purpose,
    travel_start: travelStart,
    travel_end: travelEnd,
    payment_date: paymentDate,
    corp_card_no: corpCardNo,
    transport_fee_total: params.transport_fee_budget,
    transport_fee_card: params.transport_fee_corp_card,
    daily_expense_total: params.daily_expense_budget,
    daily_expense_cash: params.daily_expense_cash,
    accommodation_total: params.accommodation_budget,
    accommodation_card: params.accommodation_corp_card,
    food_expense_total: params.food_expense_budget,
    food_expense_cash: params.food_expense_cash,
    settle_amount: params.settle_amount,
    reimbursement: params.reimbursement,
    business_materials: params.material_description,
  };

  // Post-fill hooks: mirror to .validate fields, set radios, schedule rows, budget cascade
  const hooks: FillHook[] = [
    {
      trigger: "post_fill",
      fn: async (f: any) => {
        // Mirror fields to .validate selectors
        await setFieldValue(f, '.validate[name="traveler"]', travelerStr);
        if (budgetControlNo) await setFieldValue(f, '.validate[name="budget_control_no"]', budgetControlNo);
        await setFieldValue(f, '.validate[name="conference_name"]', conferenceName);
        await setFieldValue(f, '.validate[name="purpose_field"]', purpose);
        if (corpCardNo) await setFieldValue(f, '.validate[name="corp_card_no"]', corpCardNo);

        // Mirror expense fields to .validate
        const expenseFields: [string, number | undefined][] = [
          ["transport_fee_total", params.transport_fee_budget],
          ["transport_fee_card", params.transport_fee_corp_card],
          ["daily_expense_total", params.daily_expense_budget],
          ["daily_expense_cash", params.daily_expense_cash],
          ["accommodation_total", params.accommodation_budget],
          ["accommodation_card", params.accommodation_corp_card],
          ["food_expense_total", params.food_expense_budget],
          ["food_expense_cash", params.food_expense_cash],
          ["settle_amount", params.settle_amount],
          ["reimbursement", params.reimbursement],
        ];
        for (const [fieldName, value] of expenseFields) {
          if (value !== undefined && value !== null) {
            await setFieldValue(f, `.validate[name="${fieldName}"]`, String(value));
          }
        }
        if (params.material_description) {
          await setFieldValue(f, '.validate[name="business_materials"]', params.material_description);
        }
      },
    },
    {
      trigger: "evaluate",
      fn: async (f: any) => {
        // Travel with invitation (default: No), Car rent (default: No)
        await f.evaluate(() => {
          const radioSelectors = [
            ['input[name="travel_with_invitation"][value="No"]', 'input[name="invitation"][value="No"]'],
            ['input[name="car_rent"][value="No"]', 'input[name="rent_car"][value="No"]'],
          ];
          for (const selectors of radioSelectors) {
            for (const sel of selectors) {
              const el = document.querySelector(sel) as HTMLInputElement;
              if (el) { el.checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); break; }
            }
          }
        });

        // Schedule rows (daily itinerary)
        if (params.schedule_rows && Array.isArray(params.schedule_rows)) {
          await f.evaluate(
            (rows: { from: string; to: string; schedule: string; transportation: string }[]) => {
              for (let i = 0; i < rows.length; i++) {
                const row = rows[i];
                const fromEl = document.querySelector(`input[name="schedule_from[${i}]"]`) as HTMLInputElement;
                const toEl = document.querySelector(`input[name="schedule_to[${i}]"]`) as HTMLInputElement;
                const schedEl = document.querySelector(`input[name="schedule_desc[${i}]"]`) as HTMLInputElement
                  || document.querySelector(`textarea[name="schedule_desc[${i}]"]`) as HTMLTextAreaElement;
                const transEl = document.querySelector(`input[name="schedule_transport[${i}]"]`) as HTMLInputElement;
                if (fromEl) fromEl.value = row.from;
                if (toEl) toEl.value = row.to;
                if (schedEl) schedEl.value = row.schedule;
                if (transEl) transEl.value = row.transportation;
              }
            },
            params.schedule_rows
          );
        }
      },
    },
  ];

  await genericFillForm(frame, fieldSchema, userData, hooks);

  // Budget account code (needs cascade wait — kept outside generic fill)
  if (params.budget_code) {
    await setSelectValue(frame, 'select[name="budget_type"]', "01"); // General expense default
    await page.waitForTimeout(2000);
    await setSelectValue(frame, 'select[name="budget_code"]', params.budget_code);
    await page.waitForTimeout(1500);
  }

  // Handle attachment
  if (params.attachment_path) {
    await attachFile(frame, params.attachment_path, slotSelector(params.attachment_slot as TravelDocSlot));
    await page.waitForTimeout(1000);
  }

  await page.waitForTimeout(1000);
  await setFormMode(frame, mode);
  const docId = await submitForm(page, frame);

  return textResult({
    error: false,
    data: {
      success: true, docId, mode, formType: "overseas_travel", subject,
      message: docId
        ? `Overseas travel settlement ${mode === "draft" ? "draft saved" : "submitted"} (doc_id: ${docId})`
        : `Overseas travel settlement ${mode} completed`,
    },
  });
}

/** Generic template-driven form handler for any form with a field_schema template */
async function submitGeneric(
  page: any,
  frame: any,
  sessionManager: SessionManager,
  config: Config,
  params: Record<string, any>,
  mode: "draft" | "request",
  formType: string,
  templateSchema: Record<string, TemplateFieldSchema>
) {
  // Build userData from params, mapping template field keys to user-supplied values
  const userData: Record<string, any> = {};
  for (const fieldKey of Object.keys(templateSchema)) {
    if (params[fieldKey] !== undefined) {
      userData[fieldKey] = params[fieldKey];
    }
  }

  // Auto-set subject if template has it and user provided title
  if (templateSchema.subject && !userData.subject && params.title) {
    userData.subject = params.title;
  }

  // Handle AJAX cascade if template defines ajax_cascade_sequence
  // (cascade fields need to be set sequentially, not via genericFillForm)
  // For now, rely on genericFillForm which handles simple fields

  await genericFillForm(frame, templateSchema, userData);

  // Handle attachment if provided
  if (params.attachment_path) {
    const validationError = validateAttachmentPath(params.attachment_path);
    if (validationError) {
      return textResult({ error: true, code: "INVALID_ATTACHMENT", message: validationError });
    }
    await attachFile(frame, params.attachment_path);
    await page.waitForTimeout(1000);
  }

  await page.waitForTimeout(1000);
  await setFormMode(frame, mode);
  const docId = await submitForm(page, frame);

  return textResult({
    error: false,
    data: {
      success: true,
      docId,
      mode,
      formType,
      message: docId
        ? `${formType} ${mode === "draft" ? "draft saved" : "submitted"} (doc_id: ${docId})`
        : `${formType} ${mode} completed`,
      note: "Filled via generic template handler. Verify form completeness via screenshot.",
    },
  });
}

function todayStr(): string {
  return new Date().toISOString().split("T")[0];
}

function tomorrow(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return d.toISOString().split("T")[0];
}


