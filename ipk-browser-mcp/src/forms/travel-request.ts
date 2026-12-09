/**
 * What the travel request form (AppFrm-023) does with its own fields, written down so the
 * handler can refuse a combination the form would silently undo.
 *
 * Read from the form's selectBound() on 2026-09-10:
 *   bound_code 19 (within metro): hides province_code/city_code, clears province_code,
 *                                 forces working_code to 197. The document view then prints
 *                                 the bound label instead of a city.
 *   bound_code 20 (out of metro): shows province/city/travel_type and hides working_code;
 *                                 Check_Form_Request refuses without all three.
 *
 * doc 299905 and 299953 were drafted as 19 + Seoul/Seoul + 198: every select reported
 * "ok" and the document held none of it. The department's own approved requests use 20.
 */

export interface FormRuleViolation {
  code: string;
  message: string;
  fields: string[];
}

/**
 * Attachment rows shared by the travel forms - request (AppFrm-023), domestic settlement
 * (AppFrm-054) and overseas settlement (AppFrm-026) render the same six rows (read live
 * 2026-09-15). The settlements also carry a generic "File Attachment" row.
 */
export const TRAVEL_DOC_SLOTS = {
  transport: "travel_doc_a[]",
  accommodation: "travel_doc_b[]",
  boarding: "travel_doc_c[]",
  etc: "travel_doc_d[]",
  verification: "travel_doc_e[]",
  poster: "travel_doc_f[]",
  general: "doc_attach_file[]",
} as const;

export type TravelDocSlot = keyof typeof TRAVEL_DOC_SLOTS;

export function slotSelector(slot: TravelDocSlot): string {
  return `input[name="${TRAVEL_DOC_SLOTS[slot]}"]`;
}

/** An attachment on a travel form must say which row it belongs in; the tool never guesses. */
export function checkAttachmentSlot(p: Record<string, any>): FormRuleViolation[] {
  const out: FormRuleViolation[] = [];
  if (p.attachment_path || (Array.isArray(p.attachment_paths) && p.attachment_paths.length)) {
    const slot = p.attachment_slot;
    const names = Object.keys(TRAVEL_DOC_SLOTS).join(", ");
    if (!slot) {
      out.push({
        code: "ATTACHMENT_SLOT_REQUIRED",
        fields: ["attachment_slot"],
        message: `this form has separate attachment rows (${names}). Say which one with attachment_slot; the file is not guessed into the first row.`,
      });
    } else if (!(slot in TRAVEL_DOC_SLOTS)) {
      out.push({
        code: "ATTACHMENT_SLOT_UNKNOWN",
        fields: ["attachment_slot"],
        message: `attachment_slot '${slot}' is not a row on this form. Rows: ${names}.`,
      });
    }
  }
  return out;
}

/** "1234-5678-9012-3456" or 16 bare digits -> the four copcard boxes; null otherwise. */
export function parseCardNo(s: string): [string, string, string, string] | null {
  const digits = String(s ?? "").replace(/[-\s]/g, "");
  if (!/^\d{16}$/.test(digits)) return null;
  return [digits.slice(0, 4), digits.slice(4, 8), digits.slice(8, 12), digits.slice(12, 16)];
}

/** car_type options on AppFrm-023 (select onchange Check_car_type), read off the live form 2026-12-09. */
export const CAR_TYPES = ["Gasoline", "Diesel", "LPG", "Electric"];

export function checkTravelRequestParams(p: Record<string, any>): FormRuleViolation[] {
  const out: FormRuleViolation[] = [];
  const bound = p.bound_code == null ? "" : String(p.bound_code);
  const hasProvince = !!(p.province_code || p.city_code);

  if (bound === "19") {
    if (hasProvince) {
      out.push({
        code: "BOUND_HIDES_PROVINCE",
        fields: ["bound_code", "province_code", "city_code"],
        message:
          "bound_code '19' (within metro) hides and clears province_code/city_code; the document " +
          "would show only 'Within Metropolitan'. Use bound_code '20' to name a province and city.",
      });
    }
    if (p.working_code && String(p.working_code) !== "197") {
      out.push({
        code: "BOUND_FORCES_WORKING_CODE",
        fields: ["bound_code", "working_code"],
        message: `bound_code '19' forces working_code to '197'; '${p.working_code}' would be overwritten. Omit working_code or use '197'.`,
      });
    }
  } else if (bound === "20") {
    if (!(p.province_code && p.city_code && p.travel_type_code)) {
      out.push({
        code: "BOUND_NEEDS_PROVINCE",
        fields: ["province_code", "city_code", "travel_type_code"],
        message: "bound_code '20' (out of metro) requires province_code, city_code and travel_type_code; the form refuses without them.",
      });
    }
    // Out-of-metro trips carry a food allowance, and the form asks whether meals are
    // provided ("How many meals are served?"). That is a fact about the trip, not a default.
    if (p.meals_served == null || p.meals_served === "") {
      out.push({
        code: "MEALS_REQUIRED",
        fields: ["meals_served"],
        message: "bound_code '20' asks whether meals are provided on the trip. Pass meals_served: 'N', or the number of meals served (1-30).",
      });
    } else if (!(String(p.meals_served) === "N" || /^([1-9]|[12]\d|30)$/.test(String(p.meals_served)))) {
      out.push({
        code: "MEALS_MALFORMED",
        fields: ["meals_served"],
        message: `meals_served must be 'N' or a count 1-30, not '${p.meals_served}'.`,
      });
    }
    if (p.working_code) {
      out.push({
        code: "BOUND_HIDES_WORKING_CODE",
        fields: ["bound_code", "working_code"],
        message: "bound_code '20' hides working_code; a value set there is not part of the document. Omit it.",
      });
    }
  }

  // Own vehicle: the form asks the fuel kind (Check_car_type), which sets the per-km rate
  // and the daily rate; without it both stay empty. The form's own-car amount is
  // rate x Seoul distance (e.g. 1852 x 46 km = 8,519); a person may claim less.
  const ownVehicle = String(p.travel_type_code ?? "") === "02";
  if (p.car_type != null && p.car_type !== "") {
    if (!ownVehicle) {
      out.push({
        code: "CAR_TYPE_WITHOUT_OWN_VEHICLE",
        fields: ["car_type", "travel_type_code"],
        message: "car_type is only asked for own vehicle (travel_type_code '02'); the form hides it otherwise.",
      });
    } else if (!CAR_TYPES.includes(String(p.car_type))) {
      out.push({
        code: "CAR_TYPE_MALFORMED",
        fields: ["car_type"],
        message: `car_type must be one of ${CAR_TYPES.join(", ")}, not '${p.car_type}'.`,
      });
    }
  } else if (ownVehicle) {
    out.push({
      code: "CAR_TYPE_REQUIRED",
      fields: ["car_type"],
      message: `Own vehicle (travel_type_code '02') needs car_type (${CAR_TYPES.join(", ")}); the form leaves the rates empty without it.`,
    });
  }
  if (p.own_car_pay != null) {
    if (!ownVehicle) {
      out.push({
        code: "OWN_CAR_PAY_WITHOUT_OWN_VEHICLE",
        fields: ["own_car_pay", "travel_type_code"],
        message: "own_car_pay is the own-vehicle row; pass it only with travel_type_code '02'.",
      });
    } else if (!(typeof p.own_car_pay === "number" && Number.isInteger(p.own_car_pay) && p.own_car_pay >= 0)) {
      out.push({
        code: "OWN_CAR_PAY_MALFORMED",
        fields: ["own_car_pay"],
        message: `own_car_pay must be a whole KRW amount >= 0 (e.g. 7057), not '${p.own_car_pay}'.`,
      });
    }
  }

  out.push(...checkAttachmentSlot(p));

  if (p.credit_card_no != null && p.credit_card_no !== "" && !parseCardNo(String(p.credit_card_no))) {
    out.push({
      code: "CARD_NO_MALFORMED",
      fields: ["credit_card_no"],
      message: "credit_card_no must be 16 digits (e.g. 1234-5678-9012-3456).",
    });
  }

  // The form fills daily_pay with the standard rate; a person may claim less
  // (e.g. 25,000 against the 30,000 standard on the KNIH project).
  if (p.daily_pay != null && !(typeof p.daily_pay === "number" && Number.isInteger(p.daily_pay) && p.daily_pay >= 0)) {
    out.push({
      code: "DAILY_PAY_MALFORMED",
      fields: ["daily_pay"],
      message: `daily_pay must be a whole KRW amount >= 0 (e.g. 25000), not '${p.daily_pay}'.`,
    });
  }

  return out;
}

/**
 * The approved documents show the transport as one label, "Own Vehicle - Gasoline": the
 * travel_type_code option plus the fuel kind (car_type). The rulebook keys that on
 * "<code>|<car_type>" (form_values), so own-vehicle trips are checked like the rest.
 */
export function transportRuleKey(travelTypeCode: string, carType: string | null | undefined): string {
  return travelTypeCode === "02" && carType ? `02|${carType}` : travelTypeCode;
}
