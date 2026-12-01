import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

/** Only these two variables configure the CLI. Nothing is read from a file, and the token is never printed. */
export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  problems: Schema.Array(Schema.String),
}) {}

export interface Config {
  readonly url: string
  readonly token: string
}

export const readConfig = (env: Readonly<Record<string, string | undefined>>): Effect.Effect<Config, ConfigError> => {
  const url = (env["CF_CI_URL"] ?? "").trim()
  const token = (env["CF_CI_TOKEN"] ?? "").trim()
  const problems: Array<string> = []
  if (url === "") problems.push("CF_CI_URL is not set")
  else if (!isUrl(url)) problems.push("CF_CI_URL is not an http(s) URL")
  if (token === "") problems.push("CF_CI_TOKEN is not set")
  return problems.length > 0 ? Effect.fail(new ConfigError({ problems })) : Effect.succeed({ url, token })
}

const isUrl = (text: string): boolean => {
  try {
    const parsed = new URL(text)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}
