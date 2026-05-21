defmodule GBrainWeb.Workspace.BrainBrowserLivesTest do
  @moduledoc """
  Chrome-only smoke tests for the brain-browser surfaces under
  /workspace/harnesses/:id/* — people, records, timeline, search.

  Each LV reads from the in-harness gbrain MCP via a StubClient
  that doesn't propagate cross-process by default; the LV catches
  the load failure and renders the chrome (sidebar, title, status
  pill). Pinning the chrome catches a router/template regression
  without depending on cross-process stub propagation.

  The lately LV is covered in its own file (smoke + happy-path
  load-error swallow).
  """

  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Harnesses.Harness
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Machines.Machine
  alias GBrain.Repo

  defp running_machine!(harness) do
    {:ok, machine} =
      %{adapter: :docker, status: :running}
      |> Machine.create_changeset()
      |> Repo.insert()

    {:ok, machine} =
      machine
      |> Machine.external_id_changeset("gbrain-machine-#{machine.id}")
      |> Repo.update()

    {:ok, machine} =
      machine
      |> Machine.endpoint_url_changeset("http://127.0.0.1:#{28_000 + harness.id}")
      |> Repo.update()

    {:ok, _harness} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> Repo.update()

    machine
  end

  defp setup_authorized(conn) do
    user = user_fixture()
    org = org_fixture(creator: user)
    harness = harness_fixture(org)
    _ = running_machine!(harness)

    %{harness_id: harness.id, auth_token: "shared-secret-#{harness.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()

    conn =
      conn
      |> Phoenix.ConnTest.init_test_session(%{})
      |> Plug.Conn.put_session(:user_id, user.id)

    {conn, Repo.reload!(harness)}
  end

  @browser_paths %{
    "people" => " — People",
    # records.live calls its page "Pages" in the title (the
    # filesystem term — pages on disk in /records).
    "records" => " — Pages",
    "timeline" => " — Timeline",
    "search" => " — Search"
  }

  describe "anonymous → redirect" do
    test "every brain-browser path redirects an anonymous visitor", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)

      for {path, _suffix} <- @browser_paths do
        assert {:error, {:redirect, %{to: "/"}}} =
                 live(conn, "/workspace/harnesses/#{harness.id}/#{path}"),
               "expected #{path} to redirect anonymous"
      end
    end
  end

  describe "non-member → redirect" do
    test "every brain-browser path redirects a non-member", %{conn: conn} do
      user = user_fixture()
      org = org_fixture()
      harness = harness_fixture(org)

      conn =
        conn
        |> Phoenix.ConnTest.init_test_session(%{})
        |> Plug.Conn.put_session(:user_id, user.id)

      for {path, _suffix} <- @browser_paths do
        assert {:error, {:redirect, _}} =
                 live(conn, "/workspace/harnesses/#{harness.id}/#{path}"),
               "expected #{path} to redirect non-member"
      end
    end
  end

  describe "authorized → page chrome renders" do
    test "each brain-browser path renders the title suffix + harness name", %{conn: conn} do
      {conn, harness} = setup_authorized(conn)

      for {path, suffix} <- @browser_paths do
        {:ok, _view, html} = live(conn, "/workspace/harnesses/#{harness.id}/#{path}")

        assert html =~ harness.name,
               "#{path}: expected harness name in body"

        assert html =~ suffix,
               "#{path}: expected '#{suffix}' in title"
      end
    end
  end
end
