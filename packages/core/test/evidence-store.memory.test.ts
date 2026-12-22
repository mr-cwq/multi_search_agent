import { describe, expect, it } from "vitest";

import { createMemoryEvidenceStore } from "../src/adapters/memory/evidence-store.js";
import { documentIdentity } from "../src/adapters/ids/document-id.js";

import { describeEvidenceStoreContract } from "./support/evidence-store-contract.js";

describeEvidenceStoreContract("memory", () => createMemoryEvidenceStore());

describe("document identity", () => {
  it("folds two spellings of one URL onto one id", () => {
    const plain = documentIdentity("https://example.com/a/b");
    const noisy = documentIdentity("HTTPS://Example.com:443/a/b/?utm_source=x#section");

    expect(plain.ok && plain.value.id).toBe("doc_ed1d4137647b");
    expect(noisy.ok && noisy.value.id).toBe(plain.ok && plain.value.id);
  });

  it("keeps the canonical URL and the digest that decides uniqueness", () => {
    const identity = documentIdentity("http://example.com:80/a");

    expect(identity.ok && identity.value.url).toBe("http://example.com/a");
    expect(identity.ok && identity.value.urlHash).toMatch(/^[0-9a-f]{64}$/);
    expect(identity.ok && identity.value.id).toMatch(/^doc_[0-9a-f]{12}$/);
  });

  it("refuses a URL that could never have been fetched", () => {
    const identity = documentIdentity("file:///etc/passwd");

    expect(identity.ok).toBe(false);
    if (!identity.ok) {
      expect(identity.error.code).toBe("E_INPUT_INVALID_VALUE");
    }
  });
});
