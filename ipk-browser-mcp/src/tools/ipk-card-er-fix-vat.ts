/**
 * ipk_card_er_fix_vat: corrects "Amount excl. VAT" on ONE existing card ER draft
 * (AppFrm-021, in the person's type=drafts list) for an overseas IT subscription - VAT 0,
 * excl. VAT = total. Drafts 302242-302244 (2026-10-26) were saved with VAT zeroed but
 * item_amount_ral1[] still carrying the form's 10/11 split; the create path is fixed
 * (ipk-submit.ts Step 2b-iii), these drafts must be edited in place.
 *
 * Edit page (document_write.php?...&type=drafts&doc_id=N, live read-only inspection
 * 2026-10-26 of 302242/302243/302244):
 *  - [ Save ]    = fn_Edit_Check('update', 'drafts'): mode1='drafts', then Check_Form_Request('update')
 *  - [ Request ] = mode1='request', then Check_Form_Request('update')  <- never used here
 *  Check_Form_Request shows the "Evidence Check" $.confirm, whose Next posts form1 to the
 *  budget_check_er popup - the same flow as the create page, so saveCardExpenseRDDraft
 *  runs it with mode1 'drafts' instead of 'draft' and the edit runner below.
 *  - body onload (Reset_Form -> process_money) recomputes item_amount[] = ral1 + vat, so the
 *    DOM total is already WRONG (247,394 for a 272,133 doc) when the page opens. The real
 *    total is the server-rendered value attribute, cross-checked against document_view.
 *  - existing attachments are server-side links (.attatch_file_link). Their [Delete] is
 *    del_file(n): confirm(), then del_no=n, mode='file' and an IMMEDIATE form1.submit() - the
 *    server deletes the file right then, not at [Save] (2026-10-26 Edit-page source of
 *    302242/302243). So this tool never deletes: add_attachments puts new files in the
 *    page's own doc_attach_file[] slots (attachFiles, uploaded by the [Save] post), and a
 *    file it "replaces" is only checked to be there and reported for the person to delete
 *    by hand. del_no/mode must be empty before the save. The attachment list read back must
 *    be exactly before + added (ATTACHMENTS_MISMATCH otherwise).
 *  - fix_vat:false (or a draft already at VAT 0 / excl = total) is an attachment-only edit:
 *    the Edit page's on-load amounts must equal document_view's before saving, and
 *    document_view's amounts must be unchanged after (AMOUNTS_CHANGED otherwise).
 *
 * Returned for revision (doc 303411, 2026-12-09): not in type=drafts; document_view (no
 * type=) shows [ Revision Complete ] (required) and "History of Return to Requester". Its Edit
 * page (type= empty) has only [ Save ] = fn_Edit_Check('update', ''): mode1 stays '', then the
 * same Check_Form_Request -> Evidence Check Next -> budget_check_er popup as drafts. The save
 * runs exactly that (runReturnedSaveFlow), with mode1 required to be [''] on load and right
 * before submit_form(), and is read back as RETURNED_UPDATED / RETURNED_UPDATE_NOT_CONFIRMED /
 * STATE_CHANGED. dry_run also reports the Edit URL, the save handlers' source text (String(fn))
 * and the save/delete controls - text only. [Revision Complete] / [Reject] are never pressed.
 * `total` (optional) lowers the final amount, e.g. after a VAT refund: VAT 0, excl. = total.
 *
 * dry_run (default) reads and fills the values in the page, saves nothing, needs no
 * authorization. A save needs a one-time "doc:<doc_id>" entry in
 * ~/.config/ipk-browser-mcp/card-er-draft-authorizations.json (card-er-authorization.ts),
 * consumed before any click.
 */
import { z } from "zod";
import { SessionManager } from "../browser/session.js";
import { Config } from "../types.js";
import { textResult } from "../util.js";
import { navigateInFrame } from "../browser/iframe-helper.js";
import { audit } from "../internal/audit.js";
import { isOverseasItSubscription } from "../forms/card-er.js";
import { cardErAuthorizationPath, consumeCardErDocEditAuthorization, type CardErDocEditAuthorization } from "../forms/card-er-authorization.js";
import { detectSubmittedOnDocumentView } from "../browser/card-er-location.js";
import { listHasDoc } from "../browser/draft-guard.js";
import { parseCardErItemRows, parseFileAttachmentList, type CardErItemRow } from "../forms/document-view.js";
import { saveCardExpenseRDDraft, type CardErRun } from "./ipk-submit.js";
import { EVIDENCE_DIR, validateAttachmentPath } from "../security/attachment-path.js";
import { attachFiles } from "../internal/primitives/attachment.js";
import { checkOrgPolicy } from "../policy/org-policy.js";
import * as path from "path";
import * as fs from "fs";

export const ipkCardErFixVatSchema = {
  doc_id: z.string().regex(/^\d+$/).describe("The card ER to correct: a draft in the person's type=drafts list, or a doc returned for revision ([ Revision Complete ] shown)."),
  dry_run: z.boolean().default(true).describe(
    "Default true: reads the draft, fills VAT 0 / excl. VAT = total in the Edit page and reports it - saves nothing. " +
    "false: needs a one-time { \"doc:<doc_id>\": { \"doc_id\": \"<doc_id>\", \"authorized_at\": \"<ISO>\", \"note\": \"...\" } } entry in " +
    "~/.config/ipk-browser-mcp/card-er-draft-authorizations.json, consumed before any click."
  ),
  fix_vat: z.boolean().default(true).describe(
    "Default true: set VAT 0 / excl. VAT = total (overseas IT subscriptions only; a no-op when already so). " +
    "false: attachment-only edit - amounts must be unchanged after the save."
  ),
  add_attachments: z.array(z.object({
    path: z.string().describe("Absolute path under data/attachments/ (the person's own file, e.g. a signed invoice)."),
    replaces: z.string().optional().describe(
      "File name of an attachment already on the draft that this one supersedes. It must be attached; it is NOT deleted " +
      "(the page's [Delete] posts immediately) - it is reported in left_for_person_to_delete."
    ),
  })).max(5).default([]).describe("Files to add to the draft in the same [ Save ]."),
  total: z.number().int().positive().optional().describe(
    "Final total in whole KRW (e.g. original charge minus a VAT-refund cancellation slip). With fix_vat, sets VAT 0 and " +
    "excl. VAT = total = this value. Must not exceed the doc's current total (a refund only lowers it)."
  ),
};

export const ipkCardErFixVatDescription =
  "Edit one existing card ER (AppFrm-021) DRAFT through the Edit page's own [Save] (mode1='drafts'; never [Request]): " +
  "correct an overseas IT subscription (RunPod/Claude/OpenAI/Google Cloud/...) to VAT 0 and Amount excl. VAT = Total " +
  "(optionally a lower final total, e.g. after a VAT refund), and/or add files from data/attachments (add_attachments; " +
  "a superseded file is never deleted - the person deletes it). A doc RETURNED FOR REVISION is saved through its own " +
  "[ Save ] (fn_Edit_Check('update',''), mode1 ''); the tool never presses [Revision Complete] or [Reject] - those stay the person's. " +
  "Refuses docs neither in type=drafts nor returned, filed docs and multi-row docs. Reads document_view back after saving: DRAFT_UPDATED / " +
  "SUBMITTED_NOT_DRAFT / DRAFT_NOT_CONFIRMED / VALUES_NOT_UPDATED / AMOUNTS_CHANGED / ATTACHMENTS_MISMATCH; for a returned doc " +
  "RETURNED_UPDATED / RETURNED_UPDATE_NOT_CONFIRMED / STATE_CHANGED (no longer returned - never retried).";

/** Markers on document_view that the doc was returned to the drafter for revision (doc 303411, 2026-12-09). */
export function detectReturnedOnDocumentView(bodyText: string): string[] {
  const found: string[] = [];
  if (/\[\s*Revision Complete\s*\]/.test(bodyText)) found.push("Revision Complete");
  if (/History of Return to Requester/.test(bodyText)) found.push("History of Return to Requester");
  return found;
}

/** What the Edit page shows for row 1 (runs in the form frame). */
export interface EditRowState {
  rows: string;
  item_name: string;
  total_attr: string;
  total_value: string;
  vat: string;
  excl: string;
  subject: string;
  has_process_money: boolean;
  has_edit_check: boolean;
  mod_reasons: boolean;
  del_no: string;
  mode: string;
  del_no_found: boolean;
  mode_found: boolean;
  attachments: string[];
  /** Every mode1 element's value (by name and id). A returned doc's [ Save ] leaves it ''. */
  mode1: string[];
}

/** Runs in the page via frame.evaluate, which sends only this function's source - so every
 * helper must be defined inside it (a module-level helper is a ReferenceError there). */
export function readEditRowState(): EditRowState {
  /** getElementById first; if that finds nothing, fall back to getElementsByName (the Edit
   * page's del_no/mode inputs are only an id in the source this was built against, but a
   * re-render without the id would otherwise read back as "" and hide a real pending delete). */
  const readValueByIdOrName = (id: string): { value: string; found: boolean } => {
    const byId = document.getElementById(id) as HTMLInputElement | null;
    if (byId) return { value: byId.value ?? "", found: true };
    const byName = document.getElementsByName(id)[0] as HTMLInputElement | undefined;
    if (byName) return { value: byName.value ?? "", found: true };
    return { value: "", found: false };
  };
  const w = window as any;
  const at = (n: string) => document.getElementsByName(n)[1] as HTMLInputElement | undefined;
  const cnt = document.getElementsByName("er_row_cnt")[0] as HTMLSelectElement | undefined;
  const subj = document.querySelector('input[name="subject"]') as HTMLInputElement | null;
  const delNo = readValueByIdOrName("del_no");
  const mode = readValueByIdOrName("mode");
  const mode1Els = new Set<Element>(Array.from(document.getElementsByName("mode1")));
  const mode1ById = document.getElementById("mode1");
  if (mode1ById) mode1Els.add(mode1ById);
  return {
    rows: cnt ? String(cnt.value) : "",
    item_name: at("item_name[]")?.value ?? "",
    total_attr: at("item_amount[]")?.getAttribute("value") ?? "",
    total_value: at("item_amount[]")?.value ?? "",
    vat: at("item_amount_vat[]")?.value ?? "",
    excl: at("item_amount_ral1[]")?.value ?? "",
    subject: subj ? subj.value : "",
    has_process_money: typeof w.process_money === "function",
    has_edit_check: typeof w.fn_Edit_Check === "function",
    mod_reasons: document.getElementsByName("MOD_REASONS").length > 0,
    del_no: delNo.value,
    mode: mode.value,
    del_no_found: delNo.found,
    mode_found: mode.found,
    attachments: Array.from(document.querySelectorAll(".attatch_file_link")).map((a) => (a.textContent || "").trim()),
    mode1: Array.from(mode1Els).map((el) => String((el as HTMLInputElement).value ?? "")),
  };
}

/** Row 1: VAT 0, excl. VAT = the server-rendered total, then the page's own process_money(). */
export function applyOverseasVatZero(total: string): { total_value: string; total_amt: string; vat: string; excl: string } {
  const at = (n: string) => document.getElementsByName(n)[1] as HTMLInputElement | undefined;
  const vat = at("item_amount_vat[]");
  const excl = at("item_amount_ral1[]");
  if (vat) vat.value = "0";
  if (excl) excl.value = total;
  (window as any).process_money();
  const amt = document.getElementById("total_amt") as HTMLInputElement | null;
  return { total_value: at("item_amount[]")?.value ?? "", total_amt: amt ? amt.value : "", vat: vat?.value ?? "", excl: excl?.value ?? "" };
}

/** Runs in the form frame after installCardErStubs: the Edit page's own [ Save ] handler. */
export function runEditSaveFlow(): CardErRun {
  const w = window as any;
  const st = w.__ipkCardEr;
  try {
    if (typeof w.fn_Edit_Check !== "function") throw new Error("fn_Edit_Check is not defined on this page");
    w.fn_Edit_Check("update", "drafts");
  } catch (err) {
    st.pageError = err instanceof Error ? err.message : String(err);
  }
  return JSON.parse(JSON.stringify(st));
}

/** Runs in the form frame after installCardErStubs: a RETURNED doc's Edit page [ Save ] -
 * onclick="fn_Edit_Check('update', '')" (303411/303412, 2026-12-09). v='' leaves mode1 ''. */
export function runReturnedSaveFlow(): CardErRun {
  const w = window as any;
  const st = w.__ipkCardEr;
  try {
    if (typeof w.fn_Edit_Check !== "function") throw new Error("fn_Edit_Check is not defined on this page");
    w.fn_Edit_Check("update", "");
  } catch (err) {
    st.pageError = err instanceof Error ? err.message : String(err);
  }
  return JSON.parse(JSON.stringify(st));
}

/** The [ Edit ] link on document_view for this doc, if any. */
export function readEditHref(): string[] {
  return Array.from(document.querySelectorAll("a"))
    .map((a) => a.getAttribute("href") || "")
    .filter((h) => h.includes("document_write.php"));
}

/** The Edit page's save handlers as full SOURCE TEXT (String(fn)) - read, never called. */
export function readSaveHandlerSource(): Record<string, string> {
  const w = window as any;
  const src = (n: string) => (typeof w[n] === "function" ? String(w[n]) : "(not defined)");
  return { fn_Edit_Check: src("fn_Edit_Check"), Check_Form_Request: src("Check_Form_Request") };
}

/** Every link/button on the Edit page with its label and onclick/href TEXT, plus form1's
 * action/method/target and mode1/mode values - attributes only, nothing is clicked or called. */
export function readEditPageControls(): {
  controls: { tag: string; label: string; onclick: string; href: string }[];
  form1: { action: string; method: string; target: string; mode1: string; mode: string } | null;
} {
  const els = Array.from(document.querySelectorAll('a, button, input[type="button"], input[type="submit"], input[type="image"], [onclick]')) as Element[];
  const controls = els
    .map((e) => {
      const attr = (n: string) => e.getAttribute(n) ?? "";
      const label = (e.textContent || "").replace(/\s+/g, " ").trim() || attr("value") || attr("alt") || attr("title");
      return { tag: e.tagName.toLowerCase(), label, onclick: attr("onclick").slice(0, 1000), href: attr("href").slice(0, 500) };
    })
    .filter((c) => c.onclick !== "" || (c.href !== "" && c.href !== "#"))
    .slice(0, 200);
  const f = document.forms.namedItem("form1") as HTMLFormElement | null;
  const val = (n: string) => (document.getElementsByName(n)[0] as HTMLInputElement | undefined)?.value ?? "";
  const form1 = f
    ? { action: f.getAttribute("action") ?? "", method: f.getAttribute("method") ?? "", target: f.getAttribute("target") ?? "", mode1: val("mode1"), mode: val("mode") }
    : null;
  return { controls, form1 };
}

function readBodyText(): string {
  return document.body ? document.body.innerText : "";
}

const refuse = (code: string, message: string, extra: Record<string, unknown> = {}) =>
  textResult({ error: true, code, message, ...extra });

export async function handleIpkCardErFixVat(sessionManager: SessionManager, config: Config, params: Record<string, any>) {
  if (!sessionManager.isLoggedIn()) {
    return refuse("NOT_LOGGED_IN", sessionManager.getLoginState() === "expired"
      ? "Browser session expired after 30 minutes idle. Call ipk_login again."
      : "Call ipk_login first");
  }
  const docId = String(params.doc_id ?? "");
  if (!/^\d+$/.test(docId)) return refuse("DOC_ID_REQUIRED", "doc_id must be a numeric document id.");

  const fixVat = params.fix_vat !== false;
  const totalParam = params.total;
  if (totalParam !== undefined && !(typeof totalParam === "number" && Number.isInteger(totalParam) && totalParam > 0)) {
    return refuse("TOTAL_INVALID", `total must be a positive whole number of KRW (got ${JSON.stringify(totalParam)}). Nothing was changed.`);
  }
  if (totalParam !== undefined && !fixVat) {
    return refuse("TOTAL_NEEDS_FIX_VAT", "total sets VAT 0 / excl. VAT = total, so it cannot be combined with fix_vat:false. Nothing was changed.");
  }

  const page = sessionManager.getPage()!;
  let viewPath = `/Document/document_view.php?doc_id=${docId}&approve_type=AppFrm-021&type=drafts`;
  const listPath = "/Document/document_list.php?type=drafts";

  // 1. In the person's Drafts, or returned for revision; not filed.
  const inDrafts = async (): Promise<boolean | null> => {
    try {
      const f = await navigateInFrame(page, listPath, config);
      return f ? listHasDoc(String(await f.content()), docId) : null;
    } catch {
      return null;
    }
  };
  const isDraft = (await inDrafts()) === true;
  if (!isDraft) viewPath = `/Document/document_view.php?doc_id=${docId}&approve_type=AppFrm-021`;
  const frame: any = await navigateInFrame(page, viewPath, config).catch(() => null);
  if (!frame) return refuse("NAVIGATION_FAILED", "Could not open the document (main_menu frame not found). Nothing was changed.");
  const viewText = String((await frame.evaluate(readBodyText).catch(() => "")) ?? "");
  const returnedMarkers = isDraft ? [] : detectReturnedOnDocumentView(viewText);
  // The return history stays on a doc after [Revision Complete]; only the button says it is
  // still with the drafter.
  if (!isDraft && !returnedMarkers.includes("Revision Complete")) {
    return refuse("NOT_IN_DRAFTS", `doc ${docId} is not in document_list.php?type=drafts (or the list could not be read) and its document_view shows no [Revision Complete] / return history. Only drafts and docs returned for revision are edited. Nothing was changed.`);
  }
  const docState = isDraft ? "draft" : "returned";
  const markers = detectSubmittedOnDocumentView(viewText);
  if (markers.length > 0) {
    return refuse("NOT_A_DRAFT", `doc ${docId}'s document_view shows ${markers.join(" and ")} - it is filed, not a draft. Nothing was changed.`, { submitted_markers: markers });
  }
  const rows = parseCardErItemRows(viewText);
  if (rows.length !== 1) {
    return refuse("ROWS_UNSUPPORTED", `doc ${docId} has ${rows.length} readable item row(s); only single-row card ERs are corrected. Nothing was changed.`, { rows });
  }
  const before = rows[0];
  if (totalParam !== undefined && totalParam > before.total) {
    return refuse("TOTAL_EXCEEDS_CURRENT", `total ${totalParam} is higher than doc ${docId}'s current total ${before.total}; a refund only lowers it. Nothing was changed.`, { before });
  }
  const target: number = totalParam ?? before.total;
  const adds: { path: string; replaces?: string }[] = Array.isArray(params.add_attachments) ? params.add_attachments : [];
  if (!fixVat && adds.length === 0) {
    return refuse("NOTHING_TO_DO", "fix_vat is false and add_attachments is empty. Nothing was changed.");
  }
  if (fixVat && !isOverseasItSubscription(before.item_name)) {
    return refuse("NOT_OVERSEAS_IT_SUBSCRIPTION", `"${before.item_name}" is not an overseas IT subscription; its VAT split is not changed here (pass fix_vat:false for an attachment-only edit). Nothing was changed.`, { before });
  }
  const doVat = fixVat && !(before.vat === 0 && before.excl === target && before.total === target);
  if (!doVat && adds.length === 0) {
    return textResult({ error: false, data: { doc_id: docId, doc_state: docState, outcome: "NOTHING_TO_FIX", before, message: `doc ${docId} already has VAT 0 and excl. VAT = total (${before.total}). Nothing was changed.` } });
  }
  const attachmentsBefore = parseFileAttachmentList(viewText);

  // Files to add: the person's own, under data/attachments, not yet attached; a superseded
  // file must be attached now (it stays - the person deletes it).
  const addPaths = adds.map((a) => String(a?.path ?? ""));
  const addNames = addPaths.map((p) => path.basename(p));
  // Resolve symlinks before checking the evidence-dir/NO_GENERATED_EVIDENCE rules, so a
  // symlink placed under data/attachments pointing elsewhere (e.g. /tmp) is refused.
  const realPaths = addPaths.map((p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p; // missing file: validateAttachmentPath below reports the existing error.
    }
  });
  // Compare against EVIDENCE_DIR's own realpath, not the literal constant - if EVIDENCE_DIR
  // itself is a symlink, a file's realpath resolves to the canonical target, which would
  // never match the un-resolved constant and reject every legitimate attachment.
  let realEvidenceDir: string;
  try {
    realEvidenceDir = fs.realpathSync(EVIDENCE_DIR);
  } catch {
    realEvidenceDir = EVIDENCE_DIR;
  }
  const badPaths = addPaths.flatMap((p, i) => {
    const real = realPaths[i];
    if (!path.isAbsolute(real) || !real.startsWith(`${realEvidenceDir}/`)) return [`${p}: not under ${EVIDENCE_DIR}/`];
    const err = validateAttachmentPath(p);
    return err ? [`${p}: ${err}`] : [];
  });
  for (const v of checkOrgPolicy({ attachment_paths: realPaths }).filter((x) => x.rule === "NO_GENERATED_EVIDENCE")) badPaths.push(v.message);
  if (badPaths.length > 0) return refuse("INVALID_ATTACHMENT", `${badPaths.join("; ")}. Nothing was changed.`);
  const dupes = addNames.filter((n, i) => attachmentsBefore.includes(n) || addNames.indexOf(n) !== i);
  if (dupes.length > 0) {
    return refuse("ALREADY_ATTACHED", `doc ${docId} already has (or this call repeats) ${dupes.join(", ")}. Nothing was changed.`, { attachments: attachmentsBefore });
  }
  const replaced = adds.map((a) => a?.replaces).filter((r): r is string => typeof r === "string" && r.length > 0);
  const missing = replaced.filter((r) => !attachmentsBefore.includes(r));
  if (missing.length > 0) {
    return refuse("REPLACED_FILE_NOT_FOUND", `doc ${docId} has no attachment named ${missing.join(", ")} (it has ${attachmentsBefore.join(", ")}). Nothing was changed.`, { attachments: attachmentsBefore });
  }
  const expectedAttachments = [...attachmentsBefore, ...addNames];

  // 2. Its own Edit page.
  const hrefs: string[] = await frame.evaluate(readEditHref).catch(() => []);
  const origin = new URL(config.baseUrl).origin;
  const editUrl = hrefs
    .map((h) => { try { return new URL(h, `${origin}/Document/document_view.php`).toString(); } catch { return ""; } })
    .find((u) => new RegExp(`[?&]doc_id=${docId}(?!\\d)`).test(u) && /[?&]approve_type=AppFrm-021(?:&|$)/.test(u) &&
      (docState === "returned" || /[?&]type=drafts(?:&|$)/.test(u)));
  if (!editUrl) return refuse("EDIT_LINK_NOT_FOUND", `doc ${docId}'s document_view has no [Edit] link to document_write.php${isDraft ? " with type=drafts" : ""}. Nothing was changed.`, { hrefs });
  await navigateInFrame(page, editUrl, config);
  const state: EditRowState = await frame.evaluate(readEditRowState);
  const saveHandlerSource = docState === "returned" ? await frame.evaluate(readSaveHandlerSource).catch(() => null) : undefined;
  const allControls: ReturnType<typeof readEditPageControls> | null | undefined =
    docState === "returned" ? await frame.evaluate(readEditPageControls).catch(() => null) : undefined;
  const editPageControls = allControls
    ? { ...allControls, controls: allControls.controls.filter((c) => /save|submit|delete|del_file|Check_Form|fn_Edit|revision/i.test(`${c.onclick} ${c.href}`)) }
    : allControls;
  const total = String(before.total);
  const targetStr = String(target);
  const problems: string[] = [];
  if (state.rows !== "1") problems.push(`er_row_cnt is '${state.rows}', not '1'`);
  if (state.item_name.trim() !== before.item_name) problems.push(`row 1 item_name '${state.item_name}' differs from document_view '${before.item_name}'`);
  if (state.total_attr !== total) problems.push(`row 1 server total '${state.total_attr}' differs from document_view total ${total}`);
  if (!state.has_process_money || !state.has_edit_check) problems.push("process_money/fn_Edit_Check missing");
  if (state.mod_reasons) problems.push("the page asks for a modification reason (MOD_REASONS)");
  // A missing del_no/mode field is refused here too (before the one-time authorization is
  // consumed below) - otherwise a page that doesn't carry one wastes the authorization only
  // to be caught later by the exact same gap in the pre-submit recheck.
  if (!state.del_no_found || !state.mode_found) problems.push("del_no/mode could not be found on the Edit page (missing)");
  else if (state.del_no !== "" || state.mode !== "") problems.push(`del_no '${state.del_no}' / mode '${state.mode}' are not empty (a pending delete)`);
  if (docState === "returned" && JSON.stringify(state.mode1) !== JSON.stringify([""])) {
    problems.push(`mode1 is ${JSON.stringify(state.mode1)}, not exactly [''] (what this returned doc's [ Save ] posts)`);
  }
  if (JSON.stringify(state.attachments) !== JSON.stringify(attachmentsBefore)) problems.push(`Edit page attachments ${JSON.stringify(state.attachments)} differ from document_view ${JSON.stringify(attachmentsBefore)}`);
  if (!doVat) {
    // body onload recomputes item_amount[] = ral1 + vat; an attachment-only save posts what the page shows.
    const num = (v: string) => Number(String(v).replace(/,/g, ""));
    if (num(state.excl) !== before.excl || num(state.vat) !== before.vat || num(state.total_value) !== before.total) {
      problems.push(`the Edit page shows excl ${state.excl} / VAT ${state.vat} / total ${state.total_value} on load, document_view ${before.excl} / ${before.vat} / ${before.total}`);
    }
  }
  if (problems.length > 0) {
    await navigateInFrame(page, viewPath, config).catch(() => null);
    return refuse("EDIT_PAGE_UNEXPECTED", `The Edit page is not the one this was built against: ${problems.join("; ")}. Nothing was changed.`, { state });
  }
  const expected = doVat ? { excl: target, vat: 0, total: target } : { excl: before.excl, vat: before.vat, total: before.total };

  if (params.dry_run !== false) {
    const filled = doVat ? await frame.evaluate(applyOverseasVatZero, targetStr) : null;
    await navigateInFrame(page, viewPath, config).catch(() => null);
    const returnedExtra = docState === "returned" ? { returned_markers: returnedMarkers, edit_url: editUrl, save_handler_source: saveHandlerSource, edit_page_controls: editPageControls } : {};
    return textResult({
      error: false,
      data: {
        dry_run: true,
        doc_id: docId,
        doc_state: docState,
        ...returnedExtra,
        before,
        edit_page_on_load: { excl: state.excl, vat: state.vat, total: state.total_value },
        would_set: expected,
        filled_in_page: filled,
        attachments: attachmentsBefore,
        would_add: addNames,
        left_for_person_to_delete: replaced,
        message: docState === "returned"
          ? `dry_run: doc ${docId} is returned for revision; it would be saved through its Edit page's own [ Save ] (fn_Edit_Check('update',''), mode1 '') ` +
            `with excl. VAT ${expected.excl}, VAT ${expected.vat}, total ${expected.total}${addNames.length > 0 ? `, adding ${addNames.join(", ")}` : ""}. ` +
            `Nothing was saved. A save needs a "doc:${docId}" entry in ${cardErAuthorizationPath()}. ` +
            "The tool never presses [Revision Complete] - the person does, after checking the doc."
          :`dry_run: doc ${docId} would be saved through the Edit page's own [ Save ] (mode1='drafts') with excl. VAT ${expected.excl}, VAT ${expected.vat}, total ${expected.total}` +
            `${addNames.length > 0 ? `, adding ${addNames.join(", ")}` : ""}. ` +
            `Nothing was saved; the page was left without saving. A save needs a "doc:${docId}" entry in ${cardErAuthorizationPath()}.`,
      },
    });
  }

  // 3. One-time authorization, consumed before anything is changed or clicked.
  let auth: CardErDocEditAuthorization | null = null;
  try {
    auth = consumeCardErDocEditAuthorization(docId);
  } catch (err) {
    return refuse("CARD_ER_EDIT_REFUSED", `The authorization for doc ${docId} could not be consumed (${err instanceof Error ? err.message : String(err)}). Nothing was clicked.`);
  }
  if (!auth) {
    await navigateInFrame(page, viewPath, config).catch(() => null);
    return refuse(
      "CARD_ER_EDIT_REFUSED",
      `Saving doc ${docId} needs a one-time authorization: ${cardErAuthorizationPath()} has no ` +
      `"doc:${docId}": { "doc_id": "${docId}", "authorized_at": "<ISO>", "note": "..." } entry. A person adds it; the tool consumes it ` +
      "before clicking, so each entry allows one save attempt. Nothing was saved."
    );
  }
  audit({ action: "draft_save", code: "AUTHORIZATION_CONSUMED", field: "card_er_fix_vat", docId, mode: "draft", value: JSON.stringify({ key: `doc:${docId}`, ...auth }), ok: true });

  if (doVat) {
    const filled = await frame.evaluate(applyOverseasVatZero, targetStr);
    if (filled.total_value !== targetStr || filled.total_amt !== targetStr || filled.vat !== "0" || filled.excl !== targetStr) {
      await navigateInFrame(page, viewPath, config).catch(() => null);
      return refuse("VALUE_SET_FAILED", `After setting VAT 0 / excl. VAT ${targetStr}, the page shows ${JSON.stringify(filled)}. Nothing was clicked. The authorization was consumed.`, { filled });
    }
  }
  let attachResult: { attached: number; skipped: unknown[] } = { attached: 0, skipped: [] };
  if (addPaths.length > 0) {
    attachResult = await attachFiles(frame, addPaths);
    if (attachResult.attached !== addPaths.length) {
      await navigateInFrame(page, viewPath, config).catch(() => null);
      return refuse("ATTACHMENT_NOT_ACCEPTED",
        `${attachResult.attached}/${addPaths.length} files landed in the page's file slots (${JSON.stringify(attachResult.skipped)}). ` +
        "Nothing was clicked; the page was left without saving. The authorization was consumed.", { skipped: attachResult.skipped });
    }
  }

  return await saveCardExpenseRDDraft(
    page, frame, config,
    { subject: state.subject, effectiveBudgetCode: null, attachResult, fileCount: addPaths.length },
    {
      mode1: isDraft ? "drafts" : "",
      runner: isDraft ? runEditSaveFlow : runReturnedSaveFlow,
      preSubmitCheck: async () => {
        const s: EditRowState = await frame.evaluate(readEditRowState).catch(() => null);
        if (!s) return { ok: false, message: "the opener's Edit page could not be re-read right before submit" };
        const num = (v: string) => Number(String(v).replace(/,/g, ""));
        const problems: string[] = [];
        if (num(s.excl) !== expected.excl || num(s.vat) !== expected.vat || num(s.total_value) !== expected.total) {
          problems.push(`the opener now shows excl ${s.excl} / VAT ${s.vat} / total ${s.total_value}, not ${JSON.stringify(expected)}`);
        }
        if (s.del_no_found === false || s.mode_found === false) problems.push("del_no/mode could not be found on the opener (missing)");
        // Only del_no's emptiness is the real safety property (no pending file deletion);
        // mode's VALUE is not asserted here because the page's own fn_Edit_Check/
        // Check_Form_Request (which runs before this recheck) may legitimately write the
        // hidden `mode` input as part of a normal save - asserting it empty would refuse
        // every ordinary save, not just one with a pending delete. Only its presence (above)
        // matters.
        else if (s.del_no !== "") problems.push(`del_no '${s.del_no}' is no longer empty (a pending delete) right before submit`);
        return { ok: problems.length === 0, message: problems.join("; ") };
      },
      finish: async () => {
        const afterFrame: any = await navigateInFrame(page, viewPath, config).catch(() => null);
        const afterText = afterFrame ? String((await afterFrame.evaluate(readBodyText).catch(() => "")) ?? "") : "";
        const base = { doc_id: docId, doc_state: docState, document_view: `${origin}${viewPath}`, before, expected };
        if (!isDraft) {
          // A returned doc must still be returned: [ Revision Complete ] shown, no filed marker, not in type=drafts.
          const filed = detectSubmittedOnDocumentView(afterText);
          const stillReturned = detectReturnedOnDocumentView(afterText).includes("Revision Complete");
          const inDraftsNow = await inDrafts();
          const after: CardErItemRow | undefined = parseCardErItemRows(afterText)[0];
          const attachmentsAfter = parseFileAttachmentList(afterText);
          const details = {
            ...base, after: after ?? null, attachments_before: attachmentsBefore, attachments_after: attachmentsAfter,
            expected_attachments: expectedAttachments, left_for_person_to_delete: replaced, in_drafts: inDraftsNow,
            filed_markers: filed, still_returned: stillReturned,
          };
          if (!afterText.trim()) {
            audit({ action: "draft_save", docId, mode: "draft", ok: false, code: "RETURNED_UPDATE_NOT_CONFIRMED" });
            return refuse("RETURNED_UPDATE_NOT_CONFIRMED", `submit_form() ran for doc ${docId} but its document_view could not be read. Check it before retrying.`, details);
          }
          if (filed.length > 0 || !stillReturned || inDraftsNow === true) {
            audit({ action: "refusal", code: "STATE_CHANGED", docId, mode: "draft", ok: false });
            return refuse("STATE_CHANGED",
              `doc ${docId} NO LONGER LOOKS RETURNED FOR REVISION after the save: ` +
              `${[filed.length > 0 ? `document_view shows ${filed.join(" and ")}` : "", !stillReturned ? "no [ Revision Complete ] button" : "", inDraftsNow === true ? "it is in type=drafts" : ""].filter(Boolean).join("; ")}. ` +
              "The tool did not retry and did not repossess it - the person decides.", details);
          }
          const differs: string[] = [];
          if (inDraftsNow === null) differs.push("type=drafts could not be read to confirm the doc is not there");
          if (!after || after.excl !== expected.excl || after.vat !== expected.vat || after.total !== expected.total) {
            differs.push(`amounts are ${after ? `excl ${after.excl} / VAT ${after.vat} / total ${after.total}` : "unreadable"}, not ${expected.excl} / ${expected.vat} / ${expected.total}`);
          }
          if (JSON.stringify([...attachmentsAfter].sort()) !== JSON.stringify([...expectedAttachments].sort())) {
            differs.push(`attachments are ${JSON.stringify(attachmentsAfter)}, not ${JSON.stringify(expectedAttachments)}`);
          }
          if (differs.length > 0) {
            audit({ action: "draft_save", docId, mode: "draft", ok: false, code: "RETURNED_UPDATE_NOT_CONFIRMED" });
            return refuse("RETURNED_UPDATE_NOT_CONFIRMED", `doc ${docId} is still returned for revision, but ${differs.join("; ")}.`, details);
          }
          audit({ action: "draft_save", docId, mode: "draft", confirmed: true, ok: true, code: "RETURNED_UPDATED" });
          return textResult({
            error: false,
            data: {
              ...details,
              success: true,
              outcome: "RETURNED_UPDATED",
              message: `doc ${docId} is still returned for revision ([ Revision Complete ] shown, not filed, not in drafts) and now shows excl. VAT ${after!.excl}, VAT ${after!.vat}, total ${after!.total}` +
                `${addNames.length > 0 ? `; added ${addNames.join(", ")}` : ""}.` +
                (replaced.length > 0 ? ` Still attached, for the person to delete by hand ([Edit] -> [Delete] next to it): ${replaced.join(", ")}.` : "") +
                " [Revision Complete] was NOT pressed - the person checks the doc and presses it.",
            },
          });
        }
        const filedMarkers = detectSubmittedOnDocumentView(afterText);
        if (filedMarkers.length > 0) {
          audit({ action: "refusal", code: "SUBMITTED_NOT_DRAFT", docId, mode: "draft", ok: false });
          return refuse("SUBMITTED_NOT_DRAFT",
            `doc ${docId} was FILED FOR APPROVAL by the save: document_view shows ${filedMarkers.join(" and ")}. ` +
            "The tool did not retry and did not repossess it - the person decides.", { ...base, submitted_markers: filedMarkers });
        }
        if (!afterText.trim()) {
          return refuse("DRAFT_NOT_CONFIRMED", `submit_form() ran for doc ${docId} but its document_view could not be read. Check it before retrying.`, base);
        }
        const after: CardErItemRow | undefined = parseCardErItemRows(afterText)[0];
        const attachmentsAfter = parseFileAttachmentList(afterText);
        const stillDraft = await inDrafts();
        const details = {
          ...base, after: after ?? null, attachments_before: attachmentsBefore, attachments_after: attachmentsAfter,
          expected_attachments: expectedAttachments, left_for_person_to_delete: replaced, in_drafts: stillDraft,
        };
        if (stillDraft !== true) {
          audit({ action: "draft_save", docId, mode: "draft", ok: false, code: "DRAFT_NOT_CONFIRMED" });
          return refuse("DRAFT_NOT_CONFIRMED", `submit_form() ran; document_view shows no filed marker, but doc ${docId} is not in type=drafts. Check it before retrying.`, details);
        }
        if (!after || after.excl !== expected.excl || after.vat !== expected.vat || after.total !== expected.total) {
          const code = doVat ? "VALUES_NOT_UPDATED" : "AMOUNTS_CHANGED";
          audit({ action: "draft_save", docId, mode: "draft", ok: false, code });
          return refuse(code, `doc ${docId} is still a draft, but document_view shows ${JSON.stringify(after ?? null)}, not ${JSON.stringify(expected)}.`, details);
        }
        if (JSON.stringify([...attachmentsAfter].sort()) !== JSON.stringify([...expectedAttachments].sort())) {
          audit({ action: "draft_save", docId, mode: "draft", ok: false, code: "ATTACHMENTS_MISMATCH" });
          return refuse("ATTACHMENTS_MISMATCH", `doc ${docId} is still a draft, but its attachments are ${JSON.stringify(attachmentsAfter)}, not ${JSON.stringify(expectedAttachments)}.`, details);
        }
        audit({ action: "draft_save", docId, mode: "draft", confirmed: true, ok: true, code: "DRAFT_UPDATED" });
        return textResult({
          error: false,
          data: {
            ...details,
            success: true,
            outcome: "DRAFT_UPDATED",
            message: `doc ${docId} is still a draft (type=drafts, no filed marker) and now shows excl. VAT ${after.excl}, VAT ${after.vat}, total ${after.total}` +
              `${addNames.length > 0 ? `; added ${addNames.join(", ")}` : ""}.` +
              (replaced.length > 0 ? ` Still attached, for the person to delete by hand ([Edit] -> [Delete] next to it): ${replaced.join(", ")}.` : ""),
          },
        });
      },
    }
  );
}
