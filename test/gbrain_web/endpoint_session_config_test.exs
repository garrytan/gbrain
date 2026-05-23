defmodule GBrainWeb.EndpointSessionConfigTest do
  @moduledoc """
  Pins the Phoenix session cookie's security configuration so a
  future change can't silently weaken it. See
  `docs/identity-model.md` for the rationale on each option.

  Each property here is load-bearing against a specific threat:

    * `store: :cookie`    — sessions live in the encrypted payload
    * `signing_salt` set  — required by Plug.Session for HMAC
    * `encryption_salt`   — turns the cookie from signed-only into
                            signed-and-encrypted. Without it, the
                            cookie's contents (session ids) are
                            visible to anyone who reads the cookie.
    * `http_only: true`   — JS can't read the cookie via
                            `document.cookie`
    * `same_site: "Lax"`  — cross-site requests don't carry the
                            cookie (CSRF defense; relaxed for
                            top-level navigations so OAuth redirects
                            still work)
    * `secure` in prod    — cookie only sent over HTTPS
    * `max_age` set       — persistent cookie so users don't have to
                            re-sign-in every browser restart. Server
                            still revokes via `sessions` row.

  No `domain:` is set on purpose — Phoenix cookies are host-scoped,
  so a compromised sibling subdomain (cookie injection from
  `evil.gbrain.lol`) can't write the production app's cookie.
  """

  use ExUnit.Case, async: true

  test "session cookie config is locked down" do
    opts = GBrainWeb.Endpoint.__session_options__()

    assert Keyword.get(opts, :store) == :cookie
    assert is_binary(Keyword.get(opts, :signing_salt))
    assert is_binary(Keyword.get(opts, :encryption_salt))
    assert Keyword.get(opts, :http_only) == true
    assert Keyword.get(opts, :same_site) == "Lax"

    # secure flips with the env; we test that it's :prod-gated rather
    # than asserting on the resolved value (the test runs under :test).
    assert Keyword.get(opts, :secure) == (Mix.env() == :prod)

    # Cookie must survive browser restart (otherwise users re-sign-in
    # every morning). At least a week; if a future change drops the
    # field, this test catches it before customers complain again.
    max_age = Keyword.get(opts, :max_age)
    assert is_integer(max_age) and max_age >= 7 * 24 * 60 * 60

    # host-scoped — never set a Domain attribute
    refute Keyword.has_key?(opts, :domain)
  end
end
