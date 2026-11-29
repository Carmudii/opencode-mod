import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { swiftDeclaration } from "../src/ios-source-symbols"

const file = (text: string) => ({ text, hash: createHash("sha256").update(text).digest("hex") })

test.skipIf(process.platform !== "darwin")(
  "Swift parser locates the declaration scope and fingerprints its syntax across line shifts",
  async () => {
    const source = "struct Cart {\n func configure() {\n  let size = 32\n }\n}"
    const first = await swiftDeclaration(file(source), 3, 3)
    expect(first).toMatchObject({ typeName: "Cart", functionName: "configure()", symbol: "size", language: "swift" })
    const moved = await swiftDeclaration(file("\n" + source.replace("size = 32", "size  =    32")), 4, 4)
    expect(moved?.syntaxFingerprint).toBe(first!.syntaxFingerprint)
    const edited = await swiftDeclaration(file(source.replace("32", "48")), 3, 3)
    expect(edited?.syntaxFingerprint).not.toBe(first!.syntaxFingerprint)
    expect(await swiftDeclaration(file(source), 0, 1)).toBeUndefined()
  },
)
