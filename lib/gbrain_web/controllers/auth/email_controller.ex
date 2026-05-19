defmodule GBrainWeb.Auth.EmailController do
  @moduledoc """
  Same-device magic-link sign-in. State is split between the signed
  session cookie (holds `:sid`) and the magic link itself (a
  `Phoenix.Token` carrying email + `sid`). No DB row backs a sign-in.

  Flow:

      POST /auth/email                       — submit your email
        ├─ rate limit (per IP, per email, global)
        ├─ store :sid in session (if not already)
        ├─ mint a signed token (email + sid + ability + return_to)
        ├─ send the link via GBrain.Mailer
        └─ redirect to /auth/email/sent (prod) or /dev/mailbox (dev)

      GET  /auth/email/sent                  — "check your inbox"

      GET  /auth/email/claim/:token          — interstitial
        ├─ signature valid + not expired → render Sign-me-in form
        └─ invalid / expired             → /auth/email/invalid

      POST /auth/email/claim/:token          — actually signs in
        ├─ sig + expiry + sid match  → sign in
        ├─ sid mismatch              → /auth/email/wrong-browser
        └─ invalid / expired         → /auth/email/invalid

  Why two-step claim: corporate email scanners (Microsoft SafeLinks,
  Mimecast, Proofpoint) auto-fetch GET URLs to scan for malware. The
  GET is anonymous + idempotent, so scanners can render it without
  consequence; the POST is what actually signs anyone in, and it
  requires CSRF + the matching cookie.

  Why the session-id binding: defends against phishing (attacker
  triggers a request from their browser, victim clicks link in their
  browser, browsers differ → reject), forwarded mail, and inbox
  snoopers.
  """

  use GBrainWeb, :controller

  alias GBrain.Accounts
  alias GBrain.Accounts.EmailSignIn
  alias GBrain.RateLimit
  alias GBrainWeb.Auth.PostSignIn
  alias GBrainWeb.Auth.SignupGate
  alias GBrainWeb.Emails.SignInEmail

  require Logger

  # Per-email cap on link requests. Defends a target's inbox from
  # flooding even when an attacker rotates IPs.
  #
  # Window is 5 min because GBrain.RateLimit's cleanup deletes ETS
  # entries older than 5 min — a longer window would lose its counter
  # mid-window. 3 requests per 5 min still gives a legitimate user
  # plenty of "lost the email, retry" room.
  @per_email_limit 3
  @per_email_window_seconds 5 * 60

  # Global cap on email sends across the whole system. Bounds
  # blast-radius when an attacker rotates BOTH IPs and target emails
  # (per-IP + per-email caps don't help here). Sized for early-stage
  # signups: 60/min is well above sustained organic load and well
  # below "we're being abused."
  @global_email_limit 60
  @global_email_window_seconds 60

  @doc "POST /auth/email — accepts an email, sends a link."
  def request(conn, params) do
    email = params["email"] |> to_string() |> String.trim()
    ability = params["ability"] |> to_string()
    return_to = sanitize_return_to(params["return_to"])

    cond do
      get_session(conn, :user_id) ->
        # Already signed in. Don't mint a sign-in token they can't
        # use; just send them to where they were going.
        conn
        |> put_flash(:info, "You're already signed in.")
        |> redirect(to: ~p"/")

      not looks_like_email?(email) ->
        conn
        |> put_flash(:error, "That doesn't look like an email address. Try again?")
        |> redirect(to: ~p"/sign-in")

      not SignupGate.permit_new_signup?(EmailSignIn.normalize_email(email)) ->
        # Hard allow-list deny — render the closed screen instead of
        # silently dropping the request or pretending we mailed a link.
        redirect(conn, to: ~p"/closed")

      true ->
        normalized = EmailSignIn.normalize_email(email)

        # Two-layer rate limit:
        #   1. Global send budget — bounds total damage from any abuse
        #      shape (IP rotation, email rotation, both).
        #   2. Per-email — protects an individual victim from flooding.
        # Either limit being hit shows the user the same "we sent it"
        # page so attackers can't enumerate which bucket they tripped.
        global_ok =
          RateLimit.check(
            :email_signin_global,
            :all,
            @global_email_limit,
            @global_email_window_seconds
          ) == :ok

        per_email_ok =
          global_ok and
            RateLimit.check(
              :email_signin,
              normalized,
              @per_email_limit,
              @per_email_window_seconds
            ) == :ok

        if per_email_ok do
          send_link(conn, email, ability, return_to)
        else
          # Don't tell the user it's rate-limited — that's an
          # enumeration signal (attacker learns the address was
          # already targeted, OR that the platform is under attack).
          # Show the same "we sent it" page they'd see on success.
          unless global_ok do
            Logger.warning("[auth/email] global send budget exhausted — bot abuse likely")
          end

          conn
          |> put_session(:email_sent_to, normalized)
          |> redirect(to: ~p"/auth/email/sent")
        end
    end
  end

  defp send_link(conn, email, ability, return_to) do
    {conn, sid} = ensure_session_id(conn)
    normalized = EmailSignIn.normalize_email(email)

    token =
      EmailSignIn.mint(%{
        email: normalized,
        session_id: sid,
        ability: ability,
        return_to: return_to
      })

    link = url(~p"/auth/email/claim/#{token}")

    case normalized |> SignInEmail.build(link) |> GBrain.Mailer.deliver() do
      {:ok, _} ->
        :ok

      {:error, reason} ->
        # Don't leak the failure to the user — the same "check your
        # inbox" page is shown either way to avoid leaking delivery
        # status. Log so we can debug.
        Logger.error(
          "[auth/email] mailer delivery failed for #{redact_email(normalized)}: #{inspect(reason)}"
        )
    end

    conn
    |> put_session(:email_sent_to, normalized)
    |> redirect(to: post_send_path())
  end

  @doc "GET /auth/email/sent — \"check your inbox\" page."
  def sent(conn, _params) do
    email = get_session(conn, :email_sent_to)
    render(conn, :sent, layout: false, email: email)
  end

  @doc """
  GET /auth/email/claim/:token — interstitial. Renders a confirm page
  with a CSRF-protected POST form. Anonymous + idempotent so email
  scanners can render the page without burning anything.
  """
  def claim(conn, %{"token" => token}) do
    case EmailSignIn.peek(token) do
      {:ok, _payload} ->
        render(conn, :claim, layout: false, token: token)

      {:error, reason} when reason in [:not_found, :expired] ->
        conn
        |> put_flash(:reason, Atom.to_string(reason))
        |> redirect(to: ~p"/auth/email/invalid")
    end
  end

  @doc """
  POST /auth/email/claim/:token — verifies signature, expiry, and
  session-id binding, then signs the user in.
  """
  def confirm(conn, %{"token" => token}) do
    {conn, sid} = ensure_session_id(conn)

    case EmailSignIn.claim(token, sid) do
      {:ok, %{email: email, return_to: return_to, ability: ability}} ->
        case Accounts.sign_in_with_verified_email(email) do
          {:ok, user} ->
            conn
            |> delete_session(:email_sent_to)
            |> put_flash(:info, "Signed in as #{email}.")
            |> PostSignIn.complete(user, ability: ability, return_to: return_to)

          {:error, changeset} ->
            Logger.warning(
              "[auth/email] sign-in failed for #{redact_email(email)}: #{inspect(changeset.errors)}"
            )

            conn
            |> put_flash(:error, "Couldn't sign you in — try again?")
            |> redirect(to: ~p"/sign-in")
        end

      {:error, :wrong_browser} ->
        # Don't echo the email here — the wrong-browser page is shown
        # to whoever opened the link, which may not be the legitimate
        # user. Pass the GET-form claim URL via flash so they can
        # copy it (the POST URL would 405 on paste).
        get_url = url(~p"/auth/email/claim/#{token}")

        conn
        |> put_flash(:current_url, get_url)
        |> redirect(to: ~p"/auth/email/wrong-browser")

      {:error, reason} when reason in [:not_found, :expired] ->
        conn
        |> put_flash(:reason, Atom.to_string(reason))
        |> redirect(to: ~p"/auth/email/invalid")
    end
  end

  @doc "GET /auth/email/invalid — link is bad or expired."
  def invalid(conn, _params) do
    reason = Phoenix.Flash.get(conn.assigns.flash, :reason)
    render(conn, :invalid, layout: false, reason: reason)
  end

  @doc "GET /auth/email/wrong-browser — link was clicked from a different browser."
  def wrong_browser(conn, _params) do
    url = Phoenix.Flash.get(conn.assigns.flash, :current_url)
    render(conn, :wrong_browser, layout: false, url: url)
  end

  # ── Helpers ───────────────────────────────────────────────────────

  # Letter-opener equivalent: in dev, send the user straight to the
  # local mailbox preview instead of the customer-facing "check your
  # inbox" page. The preview's `GET /` already redirects to the most
  # recent email's URL, so the user lands directly on the email we
  # just sent — same window, no popups, no extra clicks.
  #
  # Compile-time gate. `:dev_routes` is set only in `config/dev.exs`,
  # so the literal "/dev/mailbox" string is baked into the BEAM only
  # for dev builds. Any other build returns the customer-facing path
  # — there's no runtime knob to flip.
  @dev_routes? Application.compile_env(:gbrain, :dev_routes, false)

  defp post_send_path do
    if @dev_routes?, do: "/dev/mailbox", else: ~p"/auth/email/sent"
  end

  # Phoenix's signed-cookie session has no built-in stable id; we set
  # our own value and persist it via put_session. The cookie carries
  # it across requests, so the email link's claim hit sees the same
  # value the request POST stored.
  defp ensure_session_id(conn) do
    case get_session(conn, :sid) do
      sid when is_binary(sid) and sid != "" ->
        {conn, sid}

      _ ->
        sid = generate_sid()
        {put_session(conn, :sid, sid), sid}
    end
  end

  defp generate_sid do
    16 |> :crypto.strong_rand_bytes() |> Base.url_encode64(padding: false)
  end

  # Permissive email check — RFC-compliant regexes are a footgun. Has
  # exactly one `@`, something on both sides, no whitespace, and a
  # dotted domain. Caps overall length at 254 chars (the SMTP envelope
  # max) so a 10 MB form post can't fill the network buffer.
  defp looks_like_email?(email) when is_binary(email) do
    byte_size(email) <= 254 and
      case String.split(email, "@", parts: 2) do
        [local, domain] when local != "" and domain != "" ->
          not String.contains?(email, [" ", "\t", "\n"]) and String.contains?(domain, ".")

        _ ->
          false
      end
  end

  defp looks_like_email?(_), do: false

  # Local-part hidden in logs; domain kept so deliverability triage is
  # still possible. e.g. "brad@rocketship.io" → "b***@rocketship.io".
  defp redact_email(email) when is_binary(email) do
    case String.split(email, "@", parts: 2) do
      [local, domain] ->
        first = String.slice(local, 0, 1)
        "#{first}***@#{domain}"

      _ ->
        "***"
    end
  end

  defp redact_email(_), do: "***"

  defp sanitize_return_to(nil), do: nil
  defp sanitize_return_to(""), do: nil
  defp sanitize_return_to("//" <> _), do: nil

  defp sanitize_return_to("/" <> _ = path) do
    if String.contains?(path, ":"), do: nil, else: path
  end

  defp sanitize_return_to(_), do: nil
end
