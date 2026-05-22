defmodule GBrainWeb.Auth.PostSignInTest do
  use GBrainWeb.ConnCase, async: false

  alias GBrain.Accounts.User
  alias GBrain.Repo
  alias GBrainWeb.Auth.PostSignIn

  defp insert_user!(attrs) do
    %User{}
    |> User.changeset(Enum.into(attrs, %{}))
    |> Repo.insert!()
  end

  defp fresh_conn, do: Phoenix.ConnTest.build_conn() |> Plug.Test.init_test_session(%{})

  defp active_session_user(conn), do: active_session_user_id(conn)

  describe "complete/3 — destination routing" do
    test "named user → root when no return_to or ability" do
      user = insert_user!(email: "a@b.com", name: "Bob")
      conn = PostSignIn.complete(fresh_conn(), user)

      assert redirected_to(conn) == ~p"/"
      assert active_session_user(conn) == user.id
    end

    test "named user → return_to when provided as an absolute internal path" do
      user = insert_user!(email: "a@b.com", name: "Bob")

      conn = PostSignIn.complete(fresh_conn(), user, return_to: "/workspace/account")

      assert redirected_to(conn) == "/workspace/account"
    end

    test "named user → root when only an ability is provided (ability checkout isn't routed today)" do
      user = insert_user!(email: "a@b.com", name: "Bob")

      conn = PostSignIn.complete(fresh_conn(), user, ability: "people-notes")

      assert redirected_to(conn) == ~p"/"
    end
  end

  describe "complete/3 — name gate" do
    test "user without a name → /welcome, stashes intended destination" do
      user = insert_user!(email: "a@b.com")

      conn = PostSignIn.complete(fresh_conn(), user, return_to: "/checkout/harness")

      assert redirected_to(conn) == ~p"/welcome"
      assert active_session_user(conn) == user.id
      assert get_session(conn, :post_onboarding_path) == "/checkout/harness"
    end

    test "user with empty-string name → /welcome (treat as missing)" do
      user = insert_user!(email: "blank@example.com")

      # Bypass changeset to write a literal "" so we can prove the
      # runtime check on the value, not just on nil.
      user = Ecto.Changeset.change(user, name: "") |> Repo.update!()

      conn = PostSignIn.complete(fresh_conn(), user)
      assert redirected_to(conn) == ~p"/welcome"
    end

    test "user with whitespace-only name → /welcome" do
      user = insert_user!(email: "ws@example.com")
      user = Ecto.Changeset.change(user, name: "   ") |> Repo.update!()

      conn = PostSignIn.complete(fresh_conn(), user)
      assert redirected_to(conn) == ~p"/welcome"
    end
  end

  describe "needs_name?/1" do
    test "true for nil, empty, whitespace-only" do
      assert PostSignIn.needs_name?(%User{name: nil})
      assert PostSignIn.needs_name?(%User{name: ""})
      assert PostSignIn.needs_name?(%User{name: "   "})
    end

    test "false for a real name" do
      refute PostSignIn.needs_name?(%User{name: "Brad"})
    end
  end
end
