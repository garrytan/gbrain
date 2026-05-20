defmodule GBrain.TestHelpers do
  @moduledoc "Fixtures and helpers for tests."

  alias GBrain.Repo
  alias GBrain.Accounts.User
  alias GBrain.Orgs.{Org, Membership}
  alias GBrain.Harnesses.Harness
  alias GBrain.Machines.Machine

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
  def harness_fixture(org, attrs \\ %{}) do
    attrs = Map.new(attrs)

    base = %{
      "org_id" => org.id,
      "name" => Map.get(attrs, :name, "Test Brain")
    }

    {:ok, harness} =
      base
      |> Harness.create_changeset()
      |> Repo.insert()

    # Mirror the production migration: every harness gets a Main chat
    # row pointing at the legacy session_id. Tests that need additional
    # chats can call `GBrain.Harnesses.Chats.create/2` directly.
    {:ok, _chat} =
      GBrain.Harnesses.Chats.create(harness, %{
        name: "Main",
        openclaw_session_id: "brain-#{harness.id}"
      })

    # Mirrors production: a harness without an entitlement has no
    # inference attachment by design. Tests that need an attached brain
    # call `Harnesses.record_entitlement/3` after this fixture, which
    # stamps the right :customer / :platform rows via
    # `Inference.Keys.attach_for_plan/2`.
    harness
  end

  @doc """
  Create a Machine row directly. Adapter defaults to `:docker`. Use
  `attach_machine/2` to point a Harness at the result.
  """
  def machine_fixture(attrs \\ %{}) do
    attrs = Map.new(attrs)

    base =
      %{adapter: Map.get(attrs, :adapter, :docker), status: Map.get(attrs, :status, :pending)}
      |> Map.merge(Map.take(attrs, [:external_id]))

    {:ok, machine} =
      base
      |> Machine.create_changeset()
      |> Repo.insert()

    machine
  end

  @doc """
  Attach a fresh machine row to the given harness and return
  `{harness, machine}`. Convenient one-liner for "I need a Harness
  with a running machine."
  """
  def with_machine(%Harness{} = harness, attrs \\ %{}) do
    machine = machine_fixture(attrs)

    {:ok, harness} =
      harness |> Harness.attach_machine_changeset(machine.id) |> Repo.update()

    {harness, machine}
  end
end
