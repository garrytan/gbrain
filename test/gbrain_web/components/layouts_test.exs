defmodule GBrainWeb.LayoutsTest do
  @moduledoc """
  Component-renderer tests for `GBrainWeb.Layouts`.

  Round 113 covered `flash_group/1`, `theme_toggle/1`, and
  `dev_toolbar_shown?/1`. This round pins the `dev_toolbar/1`
  body — the read-only dev status bar — across the branches that
  vary by current_user / current_org / membership role:

    * no current_user → branch/workspace render, no identity
    * current_user but no current_org → email but no org pill
    * current_user + current_org, admin membership → " · admin" suffix
    * current_user + current_org, member membership → " · member" suffix
    * current_user + current_org, no membership → org name but no role suffix

  The role branch hits `GBrain.Orgs.membership/2`, so this case
  needs `GBrain.DataCase` + real Org + Membership rows. No mocks of
  internal contexts — we exercise the real query.
  """
  use GBrain.DataCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrainWeb.Layouts

  describe "dev_toolbar/1 — anonymous" do
    test "renders DEV badge, branch, workspace; no identity chips" do
      html = render_component(&Layouts.dev_toolbar/1, %{current_user: nil, current_org: nil})

      assert html =~ ~s(data-testid="dev-toolbar")
      # DEV badge: rendered with surrounding whitespace inside the span.
      assert html =~ ~r/>\s*DEV\s*</
      assert html =~ "⌘K"
      # No user email or org pill rendered when both are nil.
      refute html =~ "@example.com"
    end

    test "uses overridable branch + workspace assigns when provided" do
      # `assign_new` only computes defaults if the assign is missing — pass
      # explicit values so the test doesn't depend on git/cwd shape.
      html =
        render_component(&Layouts.dev_toolbar/1, %{
          current_user: nil,
          current_org: nil,
          branch: "my-feature-branch",
          workspace: "scratch-workspace"
        })

      assert html =~ "my-feature-branch"
      assert html =~ "scratch-workspace"
    end
  end

  describe "dev_toolbar/1 — signed in" do
    test "renders the user email when current_user is present and no org" do
      user = user_fixture(email: "ada@example.com")

      html =
        render_component(&Layouts.dev_toolbar/1, %{
          current_user: user,
          current_org: nil,
          branch: "main",
          workspace: "ws"
        })

      assert html =~ "ada@example.com"
      # No org pill — the `:if={@current_org}` should skip the bg-neutral-content/10 span.
      refute html =~ "bg-neutral-content/10"
    end

    test "shows org name without a role suffix when user has no membership" do
      # An org owned by someone else — the viewing user isn't a member.
      owner = user_fixture(email: "owner@example.com")
      org = org_fixture(creator: owner, name: "Acme Co")

      outsider = user_fixture(email: "outsider@example.com")

      html =
        render_component(&Layouts.dev_toolbar/1, %{
          current_user: outsider,
          current_org: org,
          branch: "main",
          workspace: "ws"
        })

      assert html =~ "outsider@example.com"
      assert html =~ "Acme Co"
      # No role suffix when membership/2 returns nil.
      refute html =~ "· admin"
      refute html =~ "· member"
    end

    test "renders ' · admin' when the user is the org admin" do
      admin = user_fixture(email: "admin@example.com")
      org = org_fixture(creator: admin, name: "Owner Org")

      html =
        render_component(&Layouts.dev_toolbar/1, %{
          current_user: admin,
          current_org: org,
          branch: "main",
          workspace: "ws"
        })

      assert html =~ "admin@example.com"
      assert html =~ "Owner Org"
      assert html =~ "· admin"
    end

    test "renders ' · member' when the user is a non-admin member" do
      admin = user_fixture(email: "admin2@example.com")
      org = org_fixture(creator: admin, name: "Member Org")

      member = user_fixture(email: "member@example.com")
      {:ok, _m} = GBrain.Orgs.add_member(org, member, :member)

      html =
        render_component(&Layouts.dev_toolbar/1, %{
          current_user: member,
          current_org: org,
          branch: "main",
          workspace: "ws"
        })

      assert html =~ "member@example.com"
      assert html =~ "Member Org"
      assert html =~ "· member"
      refute html =~ "· admin"
    end
  end
end
