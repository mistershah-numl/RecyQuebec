import { describe, expect, it } from "vitest";
import { brandLabel, cleanDomain, guardRow, isChainSiteForOther, isNumberedCompanyName, sameBrandDomain, sharedDomainAllowed } from "./domain-guard";

describe("domain guard", () => {
  it("fixes glued text", () => expect(cleanDomain("gmail.comthis")).toBe("gmail.com"));
  it("never saves gmail as a website but keeps the gmail email", () => {
    const r = guardRow({ company_name: "Atelier Roy", domain: "gmail.com", email: "atelierroy@gmail.com" });
    expect(r.domain).toBeNull();
    expect(r.email).toBe("atelierroy@gmail.com");
  });
  it("drops marketplaces", () =>
    expect(guardRow({ company_name: "X", domain: "lightinthebox.com", email: null }).domain).toBeNull());
  it("keeps a trade-name website that differs from the legal name", () =>
    expect(guardRow({ company_name: "9234-8922 Québec inc.", domain: "dmggranby.ca", email: null }).domain).toBe("dmggranby.ca"));
  it("allows a shared site when the other company's name matches it", () =>
    expect(sharedDomainAllowed("mneengineering.ca", "9100-1111 Québec inc.", [{ company_name: "MNE Engineering", phone: null }], null)).toBe(true));
  it("rejects a shared site that resembles neither company", () =>
    expect(sharedDomainAllowed("mneengineering.ca", "Boulangerie Roy", [{ company_name: "Vapeup", phone: null }], null)).toBe(false));
});

describe("brand domains, numbered companies, chains", () => {
  it("reads the name part of a domain", () => {
    expect(brandLabel("wartsila.com")).toBe("wartsila");
    expect(brandLabel("shop.acme-tools.co.uk")).toBe("acme-tools");
    expect(brandLabel("cloturesbelair.masterhalco.com")).toBe("masterhalco");
    expect(brandLabel("ovotech.qc.ca")).toBe("ovotech");
  });
  it("treats the same company name on another country's ending as the company's own", () => {
    expect(sameBrandDomain("wartsila.fi", "wartsila.com")).toBe(true);
    expect(sameBrandDomain("swingpaints.de", "swingpaints.com")).toBe(true);
  });
  it("does not join different firms that share a short or plain name", () => {
    expect(sameBrandDomain("delta.com", "delta.ca")).toBe(false);
    expect(sameBrandDomain("metal.com", "metal.ca")).toBe(false);
    expect(sameBrandDomain("ca.abb.com", "produitsbel.com")).toBe(false);
    expect(sameBrandDomain("gmail.com", "gmail.ca")).toBe(false);
  });
  it("finds numbered companies only when nothing else is in the name", () => {
    expect(isNumberedCompanyName("9123-4567 QUÉBEC INC.")).toBe(true);
    expect(isNumberedCompanyName("3588718 Canada inc.")).toBe(true);
    expect(isNumberedCompanyName("9123-4567 Québec inc. (Les)")).toBe(true);
    expect(isNumberedCompanyName("EMPRESS DIV. DE 3588718 CANADA")).toBe(false);
    expect(isNumberedCompanyName("MÉTAL ACTION DIV. DE 2629-9693 QUÉBEC")).toBe(false);
    expect(isNumberedCompanyName("NÉANDER 1951")).toBe(false);
    expect(isNumberedCompanyName("Transport 2000 inc.")).toBe(false);
  });
  it("flags a chain site only for a company that does not carry the brand", () => {
    expect(isChainSiteForOther("subway.com", ["9123-4567 Québec inc.", "Restaurant Chez Paul"])).toBe(true);
    expect(isChainSiteForOther("jeancoutu.com", ["PHARMACIE MARC TREMBLAY"])).toBe(true);
    expect(isChainSiteForOther("jeancoutu.com", ["Le Groupe Jean Coutu (PJC) inc."])).toBe(false);
    expect(isChainSiteForOther("daubois.com", ["PRODUITS DAUBOIS INC."])).toBe(false);
  });
});
