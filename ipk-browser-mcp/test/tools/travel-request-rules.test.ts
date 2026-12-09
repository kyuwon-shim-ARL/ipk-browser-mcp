import { describe, it, expect } from "vitest";
import {
  checkTravelRequestParams,
  checkAttachmentSlot,
  TRAVEL_DOC_SLOTS,
  slotSelector,
  parseCardNo,
  transportRuleKey,
} from "../../src/forms/travel-request.js";

describe("bound_code combinations (what AppFrm-023's selectBound() actually does)", () => {
  it("refuses province/city under 관내 (19): the form hides and clears them", () => {
    const v = checkTravelRequestParams({ bound_code: "19", province_code: "02", city_code: "192" });
    expect(v.map((x) => x.code)).toContain("BOUND_HIDES_PROVINCE");
  });
  it("refuses working_code other than 197 under 관내: the form forces 197", () => {
    const v = checkTravelRequestParams({ bound_code: "19", working_code: "198" });
    expect(v.map((x) => x.code)).toContain("BOUND_FORCES_WORKING_CODE");
  });
  it("accepts 관내 with working_code 197 or omitted", () => {
    expect(checkTravelRequestParams({ bound_code: "19", working_code: "197" })).toEqual([]);
    expect(checkTravelRequestParams({ bound_code: "19" })).toEqual([]);
  });
  it("requires province, city and transport under 관외 (20) and refuses working_code there", () => {
    const v = checkTravelRequestParams({ bound_code: "20", working_code: "198" });
    const codes = v.map((x) => x.code);
    expect(codes).toContain("BOUND_NEEDS_PROVINCE");
    expect(codes).toContain("BOUND_HIDES_WORKING_CODE");
  });
  it("accepts the department's actual practice: 관외 + Seoul/Seoul + public transport + no meals", () => {
    expect(
      checkTravelRequestParams({ bound_code: "20", province_code: "02", city_code: "192", travel_type_code: "03", meals_served: "N" })
    ).toEqual([]);
  });
  it("관외 without meals_served is refused: the form asks and the tool must not guess", () => {
    const v = checkTravelRequestParams({ bound_code: "20", province_code: "02", city_code: "192", travel_type_code: "03" });
    expect(v.map((x) => x.code)).toEqual(["MEALS_REQUIRED"]);
    expect(checkTravelRequestParams({ bound_code: "20", province_code: "02", city_code: "192", travel_type_code: "03", meals_served: "2" })).toEqual([]);
    expect(checkTravelRequestParams({ bound_code: "20", province_code: "02", city_code: "192", travel_type_code: "03", meals_served: "yes" })[0].code).toBe("MEALS_MALFORMED");
  });
});

describe("daily_pay (budgets with their own per-diem, e.g. KNIH NFS2602-0001 at 25,000)", () => {
  const base = { bound_code: "20", province_code: "05", city_code: "135", travel_type_code: "03", meals_served: "3" };
  it("accepts a whole non-negative KRW amount", () => {
    expect(checkTravelRequestParams({ ...base, daily_pay: 25000 })).toEqual([]);
    expect(checkTravelRequestParams({ ...base, daily_pay: 0 })).toEqual([]);
  });
  it("refuses a negative, fractional or non-numeric amount before the form is touched", () => {
    for (const bad of [-1, 2500.5, "25,000", "abc"]) {
      expect(checkTravelRequestParams({ ...base, daily_pay: bad }).map((x) => x.code)).toEqual(["DAILY_PAY_MALFORMED"]);
    }
  });
});

describe("own vehicle (travel_type_code 02): fuel kind and a claimed amount below the form's", () => {
  const base = { bound_code: "20", province_code: "02", city_code: "192", travel_type_code: "02", meals_served: "N" };
  it("requires car_type: without it the form leaves the per-km rate and the daily rate empty", () => {
    expect(checkTravelRequestParams(base).map((x) => x.code)).toEqual(["CAR_TYPE_REQUIRED"]);
    expect(checkTravelRequestParams({ ...base, car_type: "Gasoline" })).toEqual([]);
  });
  it("refuses a fuel kind the form does not offer", () => {
    expect(checkTravelRequestParams({ ...base, car_type: "gas" }).map((x) => x.code)).toEqual(["CAR_TYPE_MALFORMED"]);
  });
  it("refuses car_type on any other transport: the form hides it", () => {
    expect(
      checkTravelRequestParams({ ...base, travel_type_code: "03", car_type: "Gasoline" }).map((x) => x.code)
    ).toEqual(["CAR_TYPE_WITHOUT_OWN_VEHICLE"]);
  });
  it("accepts own_car_pay as a whole KRW amount, only with own vehicle", () => {
    expect(checkTravelRequestParams({ ...base, car_type: "Gasoline", own_car_pay: 7057 })).toEqual([]);
    for (const bad of [-1, 70.5, "7,057"]) {
      expect(
        checkTravelRequestParams({ ...base, car_type: "Gasoline", own_car_pay: bad }).map((x) => x.code)
      ).toEqual(["OWN_CAR_PAY_MALFORMED"]);
    }
    expect(
      checkTravelRequestParams({ ...base, travel_type_code: "03", own_car_pay: 7057 }).map((x) => x.code)
    ).toEqual(["OWN_CAR_PAY_WITHOUT_OWN_VEHICLE"]);
  });
});

describe("attachment slots", () => {
  it("maps every named slot to its own file input", () => {
    expect(TRAVEL_DOC_SLOTS.verification).toBe("travel_doc_e[]");
    expect(TRAVEL_DOC_SLOTS.transport).toBe("travel_doc_a[]");
    expect(slotSelector("verification")).toBe('input[name="travel_doc_e[]"]');
  });
  it("an attachment on this form without a slot is refused, not guessed into the first slot", () => {
    const v = checkTravelRequestParams({ bound_code: "20", province_code: "02", city_code: "192", travel_type_code: "03", meals_served: "N", attachment_path: "/x.pdf" });
    expect(v.map((x) => x.code)).toEqual(["ATTACHMENT_SLOT_REQUIRED"]);
  });
  it("the settlement forms get the same rule (they render the same rows plus a general one)", () => {
    expect(checkAttachmentSlot({ attachment_path: "/x.pdf" }).map((x) => x.code)).toEqual(["ATTACHMENT_SLOT_REQUIRED"]);
    expect(checkAttachmentSlot({ attachment_path: "/x.pdf", attachment_slot: "general" })).toEqual([]);
    expect(slotSelector("general")).toBe('input[name="doc_attach_file[]"]');
    expect(checkAttachmentSlot({})).toEqual([]);
  });
  it("an unknown slot name is refused with the list", () => {
    const v = checkTravelRequestParams({ attachment_path: "/x.pdf", attachment_slot: "receipts" });
    expect(v[0].code).toBe("ATTACHMENT_SLOT_UNKNOWN");
    expect(v[0].message).toContain("verification");
  });
});

describe("corporate card number", () => {
  it("splits 16 digits into the four copcard boxes", () => {
    expect(parseCardNo("1234-5678-9012-3456")).toEqual(["1234", "5678", "9012", "3456"]);
    expect(parseCardNo("1234567890123456")).toEqual(["1234", "5678", "9012", "3456"]);
  });
  it("rejects anything that is not 16 digits", () => {
    expect(parseCardNo("1234-5678-9012")).toBeNull();
    expect(parseCardNo("")).toBeNull();
  });
  it("a malformed credit_card_no is refused before the form is touched", () => {
    const v = checkTravelRequestParams({ credit_card_no: "1234" });
    expect(v.map((x) => x.code)).toContain("CARD_NO_MALFORMED");
  });
});

describe("transportRuleKey (rulebook key for 'Own Vehicle - <fuel>')", () => {
  it("joins own vehicle with its fuel kind, leaves other transport as its code", () => {
    expect(transportRuleKey("02", "Gasoline")).toBe("02|Gasoline");
    expect(transportRuleKey("02", "")).toBe("02");
    expect(transportRuleKey("03", "Gasoline")).toBe("03");
  });
});
