# Disk generations

`Disk.make("docker", { path: "/var/lib/docker" })` names a folder that is already populated when a
job starts (`packages/pipeline/src/index.ts:402-408`). A generation is an archive in R2 with a
compare-and-set rule: a save built on an old generation is dropped, and the replaced object is kept
until in-flight downloads finish (`packages/server/src/hub.ts:58-79,1957-1981`).

Only a passing job on protected code may publish a generation; member pull requests, forks and
`Job.once` read but never write (`packages/server/src/run.ts:918-930`). Recent generations are
baked into start snapshots, at most once per three minutes per disk set and size
(`hub.ts:37,1901-1923`), so a job does not download them: first step after about 1 s rather than
~13 s (`bench/speed.md:74`).

`GET /api/caches` lists bases, bakes and disk generations.
