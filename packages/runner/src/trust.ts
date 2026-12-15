import { readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const SYSTEM = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"]
/** Each replaces the tool's own list of authorities, so each gets the system's list with the gateway's added. */
const BUNDLE = ["SSL_CERT_FILE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO", "REQUESTS_CA_BUNDLE", "PIP_CERT", "CARGO_HTTP_CAINFO", "AWS_CA_BUNDLE"]

/**
 * A machine without open internet reaches its allowed hosts through a gateway that has its own certificate authority,
 * named by NODE_EXTRA_CA_CERTS. What the steps start must trust it too, or every https download fails. The file is
 * written at each start: the authority differs per machine, and a saved disk would keep an old one.
 */
export function gatewayTrust(source: NodeJS.ProcessEnv, target: string = join(tmpdir(), "cf-ci-ca.crt")): Record<string, string> {
  const extra = source["NODE_EXTRA_CA_CERTS"]
  if (extra === undefined || extra === "") return {}
  try {
    const own = readFileSync(extra, "utf8")
    const system = SYSTEM.map((f) => { try { return readFileSync(f, "utf8") } catch { return "" } }).find((t) => t !== "") ?? ""
    writeFileSync(target, `${system}\n${own}`, { mode: 0o644 })
    return {
      NODE_EXTRA_CA_CERTS: extra,
      DENO_CERT: target,
      // uv's rustls verifier ignores SSL_CERT_FILE unless native/system certs are enabled;
      // with UV_SYSTEM_CERTS set it uses the platform store, which reads SSL_CERT_FILE.
      UV_SYSTEM_CERTS: "1",
      ...Object.fromEntries(BUNDLE.map((n) => [n, target])),
    }
  } catch { return { NODE_EXTRA_CA_CERTS: extra } }
}
