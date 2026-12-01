import { describe, expect, it } from "vitest"
import { sha256Hex } from "../src/sha256.ts"

// Known-answer vectors from FIPS 180-2 and NIST. A wrong constant or padding bug fails at least one of these.
describe("sha256Hex", () => {
  it.each([
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    ["abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq", "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"],
    ["a".repeat(1_000_000), "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"],
  ])("hashes %s", (input, digest) => {
    expect(sha256Hex(input)).toBe(digest)
  })

  // Tree keys are built from non-ASCII paths; the digest must be over UTF-8 bytes.
  it("hashes the UTF-8 bytes of a non-ASCII string", () => {
    expect(sha256Hex("é")).toBe("4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c")
  })
})
