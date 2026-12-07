/**
 * Where a card works. Bitrefill cards are tied to one country (a Germany card only works in German
 * stores, in euros), except worldwide ones, which Bitrefill marks "XI".
 */
export const WORLDWIDE = "XI"

// ISO 3166-1 alpha-2, without uninhabited territories. Bitrefill doesn't sell in all of them; a country
// with no cards just shows none.
const CODES =
  "AD AE AF AG AI AL AM AO AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GT GU GW GY HK HN HR HT HU ID IE IL IM IN IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TG TH TJ TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"

const regions = new Intl.DisplayNames(["en"], { type: "region" })

/** "India", or "Worldwide". */
export const countryName = (code: string, name?: string) =>
  code === WORLDWIDE ? "Worldwide" : name ?? regions.of(code) ?? code

/** 🇮🇳 from "IN"; 🌍 for worldwide. */
export const flag = (code: string) =>
  code === WORLDWIDE || !/^[A-Z]{2}$/.test(code)
    ? "🌍"
    : String.fromCodePoint(...[...code].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65))

/** Names people search by that aren't the one we show. */
const ALSO: Record<string, ReadonlyArray<string>> = {
  AE: ["UAE", "Emirates", "Dubai"],
  CI: ["Ivory Coast"],
  CV: ["Cape Verde"],
  CZ: ["Czech Republic"],
  GB: ["UK", "Great Britain", "Britain", "England"],
  MM: ["Burma"],
  MK: ["Macedonia"],
  NL: ["Holland"],
  SZ: ["Swaziland"],
  TR: ["Turkey"],
  US: ["USA", "America"]
}

/** Every country, by name, for the shop's picker. */
export const COUNTRIES = CODES.split(" ")
  .map((code) => ({ code, name: countryName(code), also: ALSO[code] }))
  .sort((a, b) => a.name.localeCompare(b.name))
