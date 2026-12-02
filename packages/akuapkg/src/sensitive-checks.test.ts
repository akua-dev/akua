import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { sensitiveChecks } from "./sensitive-checks"

const found = (source: string) =>
  sensitiveChecks(source).map(({ column, input, line, schema }) => ({ schema, input, line, column }))

describe("checks that read a sensitive input", () => {
  it.effect("reports length and pattern checks on sensitive inputs, with their place", () =>
    Effect.sync(() => {
      const source = [
        "import akua.ctx",
        "import regex",
        "",
        "schema Input:",
        "    @ui(order=10, widget=\"password\", sensitive=True)",
        "    auth_password: str",
        "    \"\"\"Dashboard password; check: len(auth_password) is documented here.\"\"\"",
        "    @ui(",
        "        group=\"Database\",",
        "        sensitive=True,",
        "    )",
        "    db_password: str",
        "    db_storage: str = \"2Gi\"",
        "",
        "    check:",
        "        len(auth_password) >= 12, \"auth_password: at least 12 characters\"",
        "        # len(db_password) in a comment is not a read",
        "        regex.match(db_password, r\"^[A-Za-z0-9]{16,}$\"), \"db_password: letters and digits\"",
        "        regex.match(db_storage, r\"^[0-9]+Gi$\"), \"db_storage: a quantity in Gi\"",
        "",
        "input: Input = ctx.input()",
        ""
      ].join("\n")
      expect(found(source)).toEqual([
        { schema: "Input", input: "auth_password", line: 16, column: 13 },
        { schema: "Input", input: "db_password", line: 18, column: 21 }
      ])
      expect(sensitiveChecks(source)[0]?.message).toBe(
        "check in schema Input reads the sensitive input `auth_password`: an install host renders it as a placeholder, " +
          "so only a presence test (`auth_password != \"\"`) can hold; validate the value in the application"
      )
    })
  )

  it.effect("allows presence tests in the forms Macro uses", () =>
    Effect.sync(() => {
      const source = [
        "schema Secrets:",
        "    @ui(sensitive=True)",
        "    google_client_secret: str = \"\"",
        "    @ui(sensitive=True)",
        "    smtp_password: str = \"\"",
        "",
        "    check:",
        "        all value in [google_client_secret, smtp_password] {",
        "            value != \"\"",
        "        }, \"every secrets value is required\"",
        "",
        "schema Input:",
        "    google_client_id: str = \"\"",
        "    smtp_host: str = \"\"",
        "    secrets: Secrets = Secrets {}",
        "",
        "    check:",
        "        google_client_id == \"\" or secrets.google_client_secret != \"\", \"google_client_id needs secrets.google_client_secret\"",
        "        smtp_host == \"\" or \"\" != secrets.smtp_password, \"smtp_host needs secrets.smtp_password\"",
        "        smtp_host or not secrets.smtp_password, \"secrets.smtp_password is only used with smtp_host\"",
        ""
      ].join("\n")
      expect(found(source)).toEqual([])
    })
  )

  it.effect("reports a nested sensitive input read through its schema, and inherited ones", () =>
    Effect.sync(() => {
      const source = [
        "schema Auth:",
        "    @ui(sensitive=True)",
        "    token: str",
        "",
        "schema Base:",
        "    @ui(sensitive=True)",
        "    api_key?: str",
        "",
        "schema Input(Base):",
        "    auth: Auth",
        "",
        "    check:",
        "        auth.token.startswith(\"tok_\"), \"auth.token must start with tok_\"",
        "        api_key in [\"a\", \"b\"]",
        "        auth.token == \"\" + \"x\"",
        "        all value in [api_key] { len(value) > 8 }",
        ""
      ].join("\n")
      expect(found(source)).toEqual([
        { schema: "Input", input: "auth.token", line: 13, column: 9 },
        { schema: "Input", input: "api_key", line: 14, column: 9 },
        { schema: "Input", input: "auth.token", line: 15, column: 9 },
        { schema: "Input", input: "api_key", line: 16, column: 23 }
      ])
    })
  )

  it.effect("ignores names that are not the schema's sensitive attributes", () =>
    Effect.sync(() => {
      const source = [
        "schema Input:",
        "    @ui(sensitive=True)",
        "    token: str",
        "    name: str",
        "",
        "    check:",
        "        len(name) > 0, \"token: needs a name\"",
        "        other.token != \"x\"",
        "",
        "_token = \"len(token)\"",
        "check = len(token)",
        ""
      ].join("\n")
      expect(found(source)).toEqual([])
    })
  )

  it.effect("allows every presence form, also without a message and followed by another check", () =>
    Effect.sync(() => {
      const source = [
        "schema Input:",
        "    @ui(sensitive=True)",
        "    token: str = \"\"",
        "    @ui(sensitive=True)",
        "    key?: str",
        "    name: str = \"\"",
        "",
        "    check:",
        "        token != \"\"",
        "        not token",
        "        \"\" != token",
        "        token",
        "        token, \"token is required\"",
        "        not name or token",
        "        name and token",
        "        \"a\" if token else \"b\"",
        "        key != None",
        "        key is not None",
        "        any v in [token, key] { v }",
        "        len(name) > 0",
        ""
      ].join("\n")
      expect(found(source)).toEqual([])
    })
  )

  it.effect("still reports a read next to a presence form", () =>
    Effect.sync(() => {
      const source = [
        "schema Input:",
        "    @ui(sensitive=True)",
        "    token: str",
        "    name: str = \"\"",
        "    flag: bool = False",
        "",
        "    check:",
        "        regex.match(\"x\", token)",
        "        token in [\"a\"]",
        "        not token in [\"a\"]",
        "        any v in [token] { v != \"\" and len(v) > 2 }",
        "        len(name or token) >= 32",
        "        regex.match(name or token, r\"^sk_\")",
        "        len(name if flag else token) > 8",
        "        len(flag and token) > 8",
        "        (name or token) == \"abc\"",
        "        (name or token).startswith(\"a\")",
        "        len({token}) > 0",
        "        all v in [token] { len(name or v) > 3 }",
        ""
      ].join("\n")
      expect(found(source).map(({ line }) => line)).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    })
  )

  it.effect("treats a password widget as sensitive, and reads each decorator on its own", () =>
    Effect.sync(() => {
      const source = [
        "schema Input:",
        "    @ui(order=1, widget=\"password\")",
        "    password: str",
        "    @ui(widget=\"select\")",
        "    @deprecated(sensitive=True)",
        "    tier: str",
        "",
        "    check:",
        "        len(password) >= 12",
        "        len(tier) > 0",
        ""
      ].join("\n")
      expect(found(source)).toEqual([{ schema: "Input", input: "password", line: 9, column: 13 }])
    })
  )

  it.effect("keeps reading a schema after a multi-line string that closes in column 0", () =>
    Effect.sync(() => {
      const source = [
        "schema Input:",
        "    script: str = \"\"\"",
        "echo hi",
        "\"\"\"",
        "    @ui(sensitive=True)",
        "    token: str",
        "",
        "    check:",
        "        len(token) > 3",
        ""
      ].join("\n")
      expect(found(source)).toEqual([{ schema: "Input", input: "token", line: 9, column: 13 }])
    })
  )
})
