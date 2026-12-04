/** Install-wide fair wait queue selector in @cf-ci/server.
 *
 *  Each test names a silent, destructive defect it guards:
 *  - a saturated repository starving another repository that has never been served;
 *  - empty waiter lists throwing or returning a phantom repo;
 *  - ties not breaking deterministically by oldest `since`, then `repo`.
 */

import { describe, expect, it, vi } from "vitest"

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }))

import { chooseNextInstallWaiter } from "../src/hub.ts"

describe("chooseNextInstallWaiter", () => {
  it("returns null when no repository is waiting", () => {
    expect(chooseNextInstallWaiter([], new Map(), 10_000)).toBeNull()
  })

  it("serves a never-served repository before a recently-served saturated one", () => {
    const waiters = [
      { repo: "org/saturated", since: 1_000 },
      { repo: "org/newcomer", since: 5_000 },
    ]
    const lastServed = new Map([["org/saturated", 9_000]])
    expect(chooseNextInstallWaiter(waiters, lastServed, 10_000)?.repo).toBe("org/newcomer")
  })

  it("alternates fairly between active repositories without starvation", () => {
    const waiters = [
      { repo: "org/a", since: 1_000 },
      { repo: "org/b", since: 2_000 },
    ]
    const served = new Map<string, number>()

    const first = chooseNextInstallWaiter(waiters, served, 3_000)
    expect(first?.repo).toBe("org/a")
    served.set(first!.repo, 3_000)

    const second = chooseNextInstallWaiter(waiters, served, 3_100)
    expect(second?.repo).toBe("org/b")
    served.set(second!.repo, 3_100)

    const third = chooseNextInstallWaiter(waiters, served, 3_200)
    expect(third?.repo).toBe("org/a")
  })

  it("breaks equal last-served ties by oldest since, then repo name", () => {
    const waiters = [
      { repo: "org/z", since: 1_000 },
      { repo: "org/a", since: 1_000 },
    ]
    expect(chooseNextInstallWaiter(waiters, { "org/z": 5_000, "org/a": 5_000 }, 6_000)?.repo).toBe("org/a")
  })
})
