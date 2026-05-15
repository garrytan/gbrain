defmodule GBrainWeb.Plugs.DevMailbox do
  @moduledoc """
  Dev-only wrapper around `Plug.Swoosh.MailboxPreview`.

  The mailbox preview iframes the raw email HTML at
  `/dev/mailbox/<id>/html`. Inside that iframe, links default to
  navigating the iframe — clicking the magic link replaces the email
  view with the sign-in interstitial, losing the mailbox.

  This plug rewrites every HTML response from the mailbox to inject
  `<base target="_blank">`. That tells the browser "links in this
  document open in a new tab unless they say otherwise," which means
  any email — sign-in, future welcome mail, password reset, anything
  — breaks out of the iframe without per-email opt-in.

  Real email clients ignore `<base>` tags as a security measure, so
  the injection has no effect on production email rendering.
  """

  @behaviour Plug

  import Plug.Conn

  @inject ~s|<base target="_blank">|

  @impl true
  def init(opts), do: Plug.Swoosh.MailboxPreview.init(opts)

  @impl true
  def call(conn, opts) do
    conn
    |> register_before_send(&inject_target_blank/1)
    |> Plug.Swoosh.MailboxPreview.call(opts)
  end

  @doc """
  before_send hook that rewrites HTML responses on the email-body
  view (`/dev/mailbox/<id>/html`) to inject `<base target="_blank">`.

  Public so the test suite can exercise it without spinning up the
  whole `Plug.Swoosh.MailboxPreview` plug — it's a pure function on
  `Plug.Conn`.
  """
  @spec inject_target_blank(Plug.Conn.t()) :: Plug.Conn.t()
  def inject_target_blank(%Plug.Conn{path_info: path_info, resp_body: body} = conn)
      when is_binary(body) and byte_size(body) > 0 do
    if email_html_response?(path_info, conn) do
      %{conn | resp_body: do_inject(body)}
    else
      conn
    end
  end

  def inject_target_blank(conn), do: conn

  # path_info is what's left after the `/dev/mailbox` forward prefix,
  # so for `/dev/mailbox/<id>/html` we see `["<id>", "html"]`.
  defp email_html_response?(path_info, conn) do
    List.last(path_info) == "html" and html_response?(conn)
  end

  defp html_response?(conn) do
    case get_resp_header(conn, "content-type") do
      [ct | _] -> String.starts_with?(ct, "text/html")
      _ -> false
    end
  end

  # Try in order — every reasonable HTML shape an email might use.
  defp do_inject(body) do
    cond do
      String.contains?(body, "<head>") ->
        String.replace(body, "<head>", "<head>" <> @inject, global: false)

      String.contains?(body, "<html>") ->
        String.replace(
          body,
          "<html>",
          "<html><head>" <> @inject <> "</head>",
          global: false
        )

      Regex.match?(~r/<body\b/i, body) ->
        Regex.replace(~r/(<body\b[^>]*>)/i, body, "\\1" <> @inject, global: false)

      true ->
        # Plain HTML fragment with no structural tags (rare). Prepend
        # the base tag; browsers tolerate it outside <head>.
        @inject <> body
    end
  end
end
