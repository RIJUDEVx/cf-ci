import * as Schema from "effect/Schema"

export const ExprOp = Schema.Literals([
  "eq", "lt", "gt", "and", "or", "not", "in", "length", "concat", "join", "orElse", "collect", "startsWith",
])
/**
 * Expressions. Total: no recursion, no loops, no user functions; cost is the node count. Evaluating one
 * gives a value or `Absent` (its producer was skipped, failed, or is gone). `Absent` is contagious;
 * only `orElse` and `status` absorb it. A `when` that is `Absent` is false.
 */
export type ExprNode =
  | { readonly _tag: "Literal"; readonly value: Schema.Json }
  | { readonly _tag: "Output"; readonly step: string } // a Step.run success value
  | { readonly _tag: "Status"; readonly job: string }
  | { readonly _tag: "Event"; readonly field: string }
  | { readonly _tag: "Input"; readonly name: string }
  | { readonly _tag: "Element" } // current matrix element
  | { readonly _tag: "FilesHash"; readonly globs: ReadonlyArray<string> } // git tree ids, GitHub API
  | { readonly _tag: "FilesList"; readonly globs: ReadonlyArray<string> } // matching tree paths, sorted, capped
  | { readonly _tag: "FilesChanged"; readonly globs: ReadonlyArray<string>; readonly except: ReadonlyArray<string> } // compare API; GitHub caps the list, and a truncated list reads as "changed"
  // Test sharding over a FilesList. `dynamic`: the shards are machines that take the files in batches from the run's
  // queue, so each element is its index only and carries no files of its own. Absent in older plans: those are static.
  | { readonly _tag: "Split"; readonly files: ExprNode; readonly shards: number; readonly suite: string; readonly dynamic?: boolean }
  | { readonly _tag: "Get"; readonly of: ExprNode; readonly key: string }
  | { readonly _tag: "Op"; readonly op: typeof ExprOp.Type; readonly args: ReadonlyArray<ExprNode> }


const Node = Schema.suspend((): Schema.Codec<ExprNode, unknown> => ExprNode)
const Globs = Schema.Array(Schema.String)
// Shard count a matrix can expand: decode rejects the plan outside it, the evaluator reads it as Absent.
const Shards = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(256)))
export const ExprNode: Schema.Codec<ExprNode, unknown> = Schema.Union([
  Schema.TaggedStruct("Literal", { value: Schema.Json }),
  Schema.TaggedStruct("Output", { step: Schema.String }),
  Schema.TaggedStruct("Status", { job: Schema.String }),
  Schema.TaggedStruct("Event", { field: Schema.String }),
  Schema.TaggedStruct("Input", { name: Schema.String }),
  Schema.TaggedStruct("Element", {}),
  Schema.TaggedStruct("FilesHash", { globs: Globs }),
  Schema.TaggedStruct("FilesList", { globs: Globs }),
  Schema.TaggedStruct("FilesChanged", { globs: Globs, except: Globs }),
  Schema.TaggedStruct("Get", { of: Node, key: Schema.String }),
  Schema.TaggedStruct("Split", { files: Node, shards: Shards, suite: Schema.String, dynamic: Schema.optionalKey(Schema.Boolean) }),
  Schema.TaggedStruct("Op", { op: ExprOp, args: Schema.Array(Node) }),
]) as never
