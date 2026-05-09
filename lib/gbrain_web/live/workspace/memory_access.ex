defmodule GBrainWeb.Workspace.MemoryAccess do
  @moduledoc """
  Auth gate every memory-scoped LiveView (`/workspace/brains/:id/*`)
  runs on mount. Same V1 rule as `HarnessAccess`: a user can see a
  Memory iff they're a member of the Memory's org. No per-Memory ACLs
  until a customer asks.
  """

  alias GBrain.{Memories, Orgs}

  @type access_result ::
          {:ok, GBrain.Memories.Memory.t(), GBrain.Orgs.Org.t()}
          | {:redirect, String.t(), String.t()}

  @spec authorize(map() | nil, String.t()) :: access_result()
  def authorize(nil, _memory_id), do: {:redirect, "/", "Sign in to view this brain."}

  def authorize(user, memory_id) when is_binary(memory_id) do
    with {:ok, memory} <- fetch_memory(memory_id),
         {:ok, org} <- fetch_member_org(memory, user) do
      {:ok, memory, org}
    end
  end

  defp fetch_memory(memory_id) do
    with {id, ""} <- Integer.parse(memory_id),
         %Memories.Memory{} = memory <- Memories.get(id) do
      {:ok, memory}
    else
      _ -> {:redirect, "/workspace", "Brain not found."}
    end
  end

  defp fetch_member_org(%Memories.Memory{org_id: org_id}, user) do
    case Orgs.get(org_id) do
      %Orgs.Org{} = org ->
        if Orgs.member?(org, user),
          do: {:ok, org},
          else: {:redirect, "/workspace", "You don't have access to that brain."}

      _ ->
        {:redirect, "/workspace", "You don't have access to that brain."}
    end
  end
end
