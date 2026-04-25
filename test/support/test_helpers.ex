defmodule GStack.TestHelpers do
  @moduledoc "Fixtures and helpers for tests."

  alias GStack.Repo
  alias GStack.Accounts.User
  alias GStack.Orgs.{Org, Membership}
  alias GStack.Brains.Brain

  @doc "Create a User with a unique email."
  def user_fixture(attrs \\ %{}) do
    attrs = Map.new(attrs)

    email =
      Map.get(attrs, :email, "user-#{System.unique_integer([:positive])}@example.com")

    {:ok, user} =
      %User{}
      |> Ecto.Changeset.cast(Map.merge(%{email: email}, attrs), [:email, :name, :picture])
      |> Ecto.Changeset.validate_required([:email])
      |> Repo.insert()

    user
  end

  @doc """
  Create an Org owned by `creator` (defaults to a fresh user). Inserts
  the creator as the first admin and as payor.
  """
  def org_fixture(attrs \\ %{}) do
    attrs = Map.new(attrs)
    creator = Map.get_lazy(attrs, :creator, &user_fixture/0)

    base = %{
      "name" => Map.get(attrs, :name, "Test Org"),
      "slug" => Map.get(attrs, :slug, "org-#{System.unique_integer([:positive])}"),
      "payor_user_id" => creator.id
    }

    {:ok, org} =
      base
      |> Org.create_changeset()
      |> Repo.insert()

    {:ok, _membership} =
      %{org_id: org.id, user_id: creator.id, role: :admin}
      |> Membership.changeset()
      |> Repo.insert()

    org
  end

  @doc "Create a Brain in the given org."
  def brain_fixture(org, attrs \\ %{}) do
    attrs = Map.new(attrs)

    base = %{
      "org_id" => org.id,
      "name" => Map.get(attrs, :name, "Test Brain"),
      "slug" => Map.get(attrs, :slug, "brain-#{System.unique_integer([:positive])}")
    }

    {:ok, brain} =
      base
      |> Brain.create_changeset()
      |> Repo.insert()

    brain
  end
end
