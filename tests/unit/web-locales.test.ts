import { describe, expect, it } from "vitest"

import { apiErrors } from "../../packages/contracts/src/contract"
import { en } from "../../apps/web/src/locales/en"
import { zhCN } from "../../apps/web/src/locales/zh-CN"

type Messages = { [key: string]: string | Messages }

/** Flattens nested messages into `section.key` paths. */
function flatten(messages: Messages, prefix = ""): Map<string, string> {
  return new Map(
    Object.entries(messages).flatMap(([key, value]) =>
      typeof value === "string"
        ? [[`${prefix}${key}`, value] as const]
        : [...flatten(value, `${prefix}${key}.`)]
    )
  )
}

const placeholders = (messages: Map<string, string>) =>
  Object.fromEntries(
    [...messages].map(([key, message]) => [
      key,
      [...message.matchAll(/{{\s*(\w+)\s*}}/g)]
        .map(([, name]) => name)
        .toSorted(),
    ])
  )

const english = flatten(en)
const chinese = flatten(zhCN)

describe("translations", () => {
  it("have the same keys in English and Chinese", () => {
    expect([...chinese.keys()].toSorted()).toEqual(
      [...english.keys()].toSorted()
    )
  })

  it("use the same placeholders in both languages", () => {
    expect(placeholders(chinese)).toEqual(placeholders(english))
  })

  it("leave no message empty", () => {
    const empty = [...english, ...chinese].filter(
      ([, message]) => message.trim() === ""
    )
    expect(empty).toEqual([])
  })

  it("pair every singular plural form with an _other form", () => {
    const unpaired = [...english.keys()].filter(
      (key) =>
        key.endsWith("_one") && !english.has(key.replace(/_one$/, "_other"))
    )
    expect(unpaired).toEqual([])
  })

  it("explain every API error code in both languages", () => {
    const unexplained = [...Object.keys(apiErrors), "BAD_REQUEST"].filter(
      (code) => !english.has(`errors.${code}`) || !chinese.has(`errors.${code}`)
    )
    expect(unexplained).toEqual([])
  })
})
