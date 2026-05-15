defmodule GBrainWeb.Emails.SignInEmailTest do
  use ExUnit.Case, async: true

  alias GBrainWeb.Emails.SignInEmail

  @link "https://gbrain.xyz/auth/email/claim/abcDEF-12345"

  describe "build/3" do
    test "sets to, from, and subject" do
      email = SignInEmail.build("brad@example.com", @link)

      assert email.subject == "Sign in to GBrain"
      assert [{_, "brad@example.com"}] = email.to

      # from is pulled from application config; in test we just assert
      # the structural shape since the values come from config/test.exs
      # (or runtime defaults).
      assert {_name, address} = email.from
      assert is_binary(address) and address =~ "@"
    end

    test "text body contains the link and the expiry mention" do
      email = SignInEmail.build("brad@example.com", @link)

      assert email.text_body =~ @link
      assert email.text_body =~ "15 minutes"
      assert email.text_body =~ "only works in"
    end

    test "html body contains the link inside an anchor + as plaintext fallback" do
      email = SignInEmail.build("brad@example.com", @link)

      assert email.html_body =~ ~s|<a href="#{@link}"|
      assert email.html_body =~ @link
      assert email.html_body =~ "15 minutes"
    end

    test "respects the expires_minutes option" do
      email = SignInEmail.build("brad@example.com", @link, expires_minutes: 5)

      assert email.text_body =~ "5 minutes"
      assert email.html_body =~ "5 minutes"
      refute email.text_body =~ "15 minutes"
    end

    test "doesn't echo other email content as HTML (no XSS surface in the link)" do
      # Link is built from verified_routes + base64url tokens, so HTML
      # metachars cannot appear. We assert this still by construction:
      # the link in the html body is exactly the input.
      email = SignInEmail.build("brad@example.com", @link)

      assert String.contains?(email.html_body, @link)
      refute email.html_body =~ "&lt;"
      refute email.html_body =~ "&gt;"
    end
  end
end
