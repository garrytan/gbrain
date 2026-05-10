defmodule GBrain.TestHelpers do
  @moduledoc "Fixtures and helpers for tests."

  alias GBrain.Repo
  alias GBrain.Accounts.User
  alias GBrain.Orgs.{Org, Membership}
  alias GBrain.Harnesses.Harness
  alias GBrain.Memories.Memory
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

    harness
  end

  @doc "Create a Memory in the given org."
  def memory_fixture(org, attrs \\ %{}) do
    attrs = Map.new(attrs)

    base = %{
      "org_id" => org.id,
      "name" => Map.get(attrs, :name, "Test Brain")
    }

    {:ok, memory} =
      base
      |> Memory.create_changeset()
      |> Repo.insert()

    memory
  end

  @doc """
  Create a Machine row directly. Adapter defaults to `:docker`. Use
  `attach_machine/2` to point a Harness or Memory at the result.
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
  Attach a fresh machine row to the given harness/memory and return
  `{owner, machine}`. Convenient one-liner for "I need a Harness with
  a running machine."
  """
  def with_machine(owner, attrs \\ %{}) do
    machine = machine_fixture(attrs)

    {:ok, owner} =
      case owner do
        %Harness{} = h ->
          h |> Harness.attach_machine_changeset(machine.id) |> Repo.update()

        %Memory{} = m ->
          m |> Memory.attach_machine_changeset(machine.id) |> Repo.update()
      end

    {owner, machine}
  end
end
