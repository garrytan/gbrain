defmodule GBrainWeb.Plugs.DevMailboxTest do
  use ExUnit.Case, async: true

  import Plug.Test
  import Plug.Conn

  alias GBrainWeb.Plugs.DevMailbox

  # Build a synthetic conn carrying the resp_body + content-type +
  # path_info that the before_send hook would see if the inner
  # Plug.Swoosh.MailboxPreview had populated them. Calling the hook
  # directly sidesteps the inner plug — we're testing rewrite logic,
  # not the mailbox.
  defp synthetic_conn(path_info, body, content_type \\ "text/html") do
    conn(:get, "/")
    |> Map.put(:path_info, path_info)
    |> put_resp_content_type(content_type)
    |> resp(200, body)
  end

  describe "inject_target_blank — what gets rewritten" do
    test "injects <base> after <head> on /dev/mailbox/<id>/html responses" do
      conn =
        synthetic_conn(["abc123", "html"], """
        <!doctype html>
        <html>
          <head><title>Sign in</title></head>
          <body><a href="/somewhere">click</a></body>
        </html>
        """)
        |> DevMailbox.inject_target_blank()

      assert conn.resp_body =~ ~s|<head><base target="_blank">|
    end

    test "wraps <html> with a synthetic <head> when the email has none" do
      # Our own SignInEmail HTML omits <head>. Make sure the fallback
      # path still injects the tag rather than leaving links iframe-
      # bound.
      conn =
        synthetic_conn(["xyz", "html"], """
        <html>
          <body><a href="/somewhere">click</a></body>
        </html>
        """)
        |> DevMailbox.inject_target_blank()

      assert conn.resp_body =~ ~s|<html><head><base target="_blank"></head>|
    end

    test "falls back to body-level injection when there's no <html> wrapper" do
      conn =
        synthetic_conn(["xyz", "html"], """
        <body class="email"><a href="/foo">click</a></body>
        """)
        |> DevMailbox.inject_target_blank()

      assert conn.resp_body =~ ~s|<body class="email"><base target="_blank">|
    end

    test "prepends the tag when there's no HTML structure at all" do
      conn =
        synthetic_conn(["xyz", "html"], "<p>bare fragment</p>")
        |> DevMailbox.inject_target_blank()

      assert conn.resp_body == ~s|<base target="_blank"><p>bare fragment</p>|
    end
  end

  describe "inject_target_blank — what is NOT rewritten" do
    test "wrapper pages without /html suffix are untouched (sidebar links navigate normally)" do
      body = "<html><head></head><body>wrapper</body></html>"

      conn =
        synthetic_conn(["abc123"], body)
        |> DevMailbox.inject_target_blank()

      refute conn.resp_body =~ ~s|<base target="_blank">|
      assert conn.resp_body == body
    end

    test "non-HTML responses are untouched" do
      conn =
        synthetic_conn(["abc", "html"], ~s|{"link":"http://x"}|, "application/json")
        |> DevMailbox.inject_target_blank()

      refute conn.resp_body =~ "<base"
    end

    test "empty body is untouched" do
      conn =
        synthetic_conn(["abc", "html"], "")
        |> DevMailbox.inject_target_blank()

      assert conn.resp_body == ""
    end
  end
end
