import type { ExprNode, FilesOracle, PlanPipeline, PlanStep } from "@cf-ci/plan"

type Pipeline = typeof PlanPipeline.Type
/** Every answer about the commit's files a pipeline can ask for, computed once so a run never needs the tree. */
export interface FileFacts { readonly hash: Readonly<Record<string, string>>; readonly changed: Readonly<Record<string, boolean>>; readonly list: Readonly<Record<string, ReadonlyArray<string> | null>> }

const stepExprs = (s: typeof PlanStep.Type): ReadonlyArray<ExprNode> => {
  switch (s._tag) {
    case "Exec": return [s.when, ...s.argv]
    case "Shell": return [s.when, ...s.args]
    case "Program": return [s.when, ...Object.values(s.input)]
    case "ArtifactPut": return [s.when, s.path]
    case "ArtifactGet": return [s.when, s.from]
    case "Summary": return [s.when, s.markdown]
  }
}
export const jobExprs = (j: Pipeline["jobs"][number]): ReadonlyArray<ExprNode> => [
  j.when, ...Object.values(j.env), ...j.steps.flatMap(stepExprs), ...j.caches.map((c) => c.key),
  ...(j.matrix === undefined ? [] : [j.matrix.over, j.matrix.key]),
  ...(j.base === undefined ? [] : [j.base.key, ...j.base.steps.flatMap(stepExprs)]),
  ...(j.reuse === undefined ? [] : [j.reuse.key]),
  ...(j.effect._tag === "Once" ? [j.effect.lock, ...(j.effect.url === undefined ? [] : [j.effect.url])] : []),
  ...(j.checkout._tag === "Commit" && j.checkout.ref !== undefined ? [j.checkout.ref] : []),
]

export const files = (p: Pipeline, oracle: FilesOracle): FileFacts => {
  const hash: Record<string, string> = {}
  const changed: Record<string, boolean> = {}
  const list: Record<string, ReadonlyArray<string> | null> = {}
  const visit = (n: ExprNode): void => {
    switch (n._tag) {
      case "FilesHash": hash[JSON.stringify(n.globs)] ??= oracle.hash(n.globs); return
      case "FilesList": list[JSON.stringify(n.globs)] ??= oracle.list(n.globs); return
      case "FilesChanged": changed[JSON.stringify([n.globs, n.except])] ??= oracle.changed(n.globs, n.except); return
      case "Split": visit(n.files); return
      case "Get": visit(n.of); return
      case "Op": n.args.forEach(visit); return
      default: return
    }
  }
  for (const j of p.jobs) jobExprs(j).forEach(visit)
  if (p.concurrency !== undefined) visit(p.concurrency.group)
  return { hash, changed, list }
}
