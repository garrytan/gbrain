defmodule GStackWeb.BrainControllerTest do
  use GStackWeb.ConnCase, async: true
  use Oban.Testing, repo: GStack.Repo

  alias GStack.Tenants
  alias GStack.Workers.ProvisionJob

  test "POST /begin creates a tenant, pins session, redirects to /brain", %{conn: conn} do
    conn = post(conn, ~p"/begin", %{})

    assert redirected_to(conn) == "/brain"
    slug = get_session(conn, "current_tenant_slug")
    assert String.starts_with?(slug, "brain-")
    assert Tenants.get_by_slug(slug)
    assert [%Oban.Job{worker: "GStack.Workers.ProvisionJob"}] = all_enqueued(worker: ProvisionJob)
  end

  test "POST /begin always generates a slug (no user-supplied name)", %{conn: conn} do
    conn = post(conn, ~p"/begin", %{})
    slug = get_session(conn, "current_tenant_slug")
    assert String.starts_with?(slug, "brain-")
  end

  test "POST /begin with a known ability stashes the ability id in the session", %{conn: conn} do
    conn = post(conn, ~p"/begin", %{"ability" => "people-notes"})

    assert redirected_to(conn) == "/brain"
    assert get_session(conn, "pitched_ability_id") == "people-notes"
  end

  test "POST /begin with an unknown ability ignores it silently", %{conn: conn} do
    conn = post(conn, ~p"/begin", %{"ability" => "not-a-real-ability"})

    assert redirected_to(conn) == "/brain"
    refute get_session(conn, "pitched_ability_id")
  end

  test "DELETE /session clears the session", %{conn: conn} do
    conn =
      conn
      |> Plug.Test.init_test_session(%{
        "user_id" => "uid-42",
        "current_tenant_slug" => "something",
        "pitched_ability_id" => "people-notes"
      })
      |> delete(~p"/session")

    assert redirected_to(conn) == "/"
    assert get_session(conn, :user_id) == nil
    assert get_session(conn, "current_tenant_slug") == nil
    assert get_session(conn, "pitched_ability_id") == nil
  end
end
