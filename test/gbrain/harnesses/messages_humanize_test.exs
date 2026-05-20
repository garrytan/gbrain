defmodule GBrain.Harnesses.MessagesHumanizeTest do
  @moduledoc """
  Pins every clause of `Messages.humanize_error/1`. Each clause is a
  customer-facing chat string — moving the prose is fine but doing it
  silently isn't. A test failure here = an intentional copy decision
  that needs review.

  The 401/429/credit-balance string-matching clauses are also covered
  obliquely in open_claw_test.exs; the table below is the canonical
  per-clause pin for the atom + tuple variants the source file
  declares explicitly.
  """

  use ExUnit.Case, async: true

  alias GBrain.Harnesses.Messages

  describe "humanize_error/1 — atom reasons" do
    @atom_cases [
      {:gateway_readiness_timeout, "didn't answer in time"},
      {:pairing_timeout, "hasn't finished pairing"},
      {:no_machine, "hasn't been set up yet"},
      {:no_endpoint_url, "isn't reachable yet"},
      {:no_credential, "hasn't been paired yet"},
      {:empty_reply, "replied with nothing"},
      {:empty, "replied with nothing"}
    ]

    for {reason, fragment} <- @atom_cases do
      test "#{inspect(reason)} → \"…#{fragment}…\"" do
        assert Messages.humanize_error(unquote(reason)) =~ unquote(fragment)
      end
    end
  end

  describe "humanize_error/1 — tuple reasons" do
    test "{:agent_error, summary} passes the upstream summary through verbatim" do
      # Upstream message wins — we trust the agent to format its own
      # error context (model name, tool error, etc.).
      assert Messages.humanize_error({:agent_error, "tool 'web_fetch' failed: 404"}) ==
               "tool 'web_fetch' failed: 404"
    end

    test "{:rpc_error, _} → generic 'couldn't reach' (any inner reason)" do
      assert Messages.humanize_error({:rpc_error, :timeout}) =~ "Couldn't reach"
      assert Messages.humanize_error({:rpc_error, %{some: :detail}}) =~ "Couldn't reach"
    end

    test "{:approve_failed, _} → 'pairing failed'" do
      assert Messages.humanize_error({:approve_failed, :anything}) =~ "Pairing this brain failed"
    end

    test "{:unexpected_agent_payload, _} → 'something unexpected'" do
      assert Messages.humanize_error({:unexpected_agent_payload, "weird"}) =~
               "something unexpected"
    end
  end

  describe "humanize_error/1 — string upstream wire shapes" do
    test "HTTP 401 + authentication_error → credentials-rotated copy" do
      out = Messages.humanize_error("HTTP 401 authentication_error: invalid x-api-key")
      assert out =~ "rejected our credentials"
    end

    test "HTTP 403 + authentication_error also matches (some providers use 403)" do
      out = Messages.humanize_error("HTTP 403 authentication_error: forbidden")
      assert out =~ "rejected our credentials"
    end

    test "401 alone without authentication_error tag passes through unchanged" do
      # Discriminator is the auth tag — a humanized message that
      # mentions 401 shouldn't be re-humanized.
      raw = "Brain is restarting after a 401 last time."
      assert Messages.humanize_error(raw) == raw
    end

    test "no_provider_key → 'AI provider isn't configured'" do
      assert Messages.humanize_error("inference proxy: no_provider_key") =~ "isn't configured"
    end

    test "HTTP 429 → 'rate-limiting us right now'" do
      assert Messages.humanize_error("HTTP 429 too many requests") =~ "rate-limiting"
    end

    test "Anthropic 'credit balance is too low' → billing-pointer copy" do
      out =
        Messages.humanize_error(
          "HTTP 400 invalid_request_error: Your credit balance is too low to access the Anthropic API"
        )

      assert out =~ "out of credit"
      assert out =~ "console.anthropic.com"
    end

    test "Unmatched string passes through verbatim (no double-humanizing)" do
      raw = "Brain ran out of disk space."
      assert Messages.humanize_error(raw) == raw
    end
  end

  describe "humanize_error/1 — fallback clause" do
    test "unmapped term logs a warning and returns the generic copy" do
      import ExUnit.CaptureLog

      log =
        capture_log(fn ->
          assert Messages.humanize_error({:totally_new_shape, %{x: 1}}) =~
                   "Something went wrong reaching this brain"
        end)

      # The warning is the contract that operators see "add a clause"
      # in dev / Sentry — pin it.
      assert log =~ "unmapped chat error"
      assert log =~ ":totally_new_shape"
    end
  end
end
