import { readFileSync } from "node:fs"

/** Set by the bundle script (`define`): the host's source text, baked into the runner. Undefined when run from source. */
declare const HOST_SOURCE: string | undefined

/** The in-bundle host (`host/entry.ts`), as text. The evaluator concatenates it into every bundle it builds. */
export function hostSource(): string {
  return typeof HOST_SOURCE === "string" ? HOST_SOURCE : readFileSync(new URL("./host/entry.ts", import.meta.url), "utf8")
}
