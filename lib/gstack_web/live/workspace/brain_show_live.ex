defmodule GStackWeb.Workspace.BrainShowLive do
  @moduledoc """
  Brain detail — where you see your brain and (eventually) talk to it.

  V1 is intentionally minimal: name + status + a placeholder where the
  chat interface will land. The actual chat plumbing (MachineAdapter
  exec, output streaming, conversation state) is the next focused
  commit.
  """

  use GStackWeb, :live_view

  alias GStack.{Brains, Orgs}
  alias GStack.Brains.Brain
  alias GStackWeb.Workspace.Layout

  @impl true
  def mount(%{"brain_id" => brain_id}, _session, socket) do
    user = socket.assigns[:current_user]

    brain =
      case Integer.parse(brain_id) do
        {id, ""} -> Brains.get(id)
        _ -> nil
      end

    cond do
      is_nil(user) ->
        {:ok,
         socket
         |> put_flash(:error, "Sign in to view this brain.")
         |> redirect(to: ~p"/")}

      is_nil(brain) ->
        {:ok,
         socket
         |> put_flash(:error, "Brain not found.")
         |> redirect(to: ~p"/workspace")}

      true ->
        org = Orgs.get(brain.org_id)

        cond do
          is_nil(org) or not Orgs.member?(org, user) ->
            {:ok,
             socket
             |> put_flash(:error, "You don't have access to that brain.")
             |> redirect(to: ~p"/workspace")}

          true ->
            brain = Brains.with_runtime(brain)

            {:ok,
             socket
             |> assign(:page_title, brain.name)
             |> assign(:user, user)
             |> assign(:org, org)
             |> assign(:brain, brain)
             |> assign(:status, machine_status(brain))}
        end
    end
  end

  defp machine_status(%Brain{machine: nil}), do: :no_machine
  defp machine_status(%Brain{machine: m}), do: m.status

  defp status_label(:no_machine), do: "Not yet provisioned"
  defp status_label(:pending), do: "Queued"
  defp status_label(:provisioning), do: "Provisioning…"
  defp status_label(:running), do: "Running"
  defp status_label(:degraded), do: "Degraded"
  defp status_label(:stopped), do: "Stopped"
  defp status_label(:destroyed), do: "Destroyed"

  defp status_tone(:running), do: "text-success"
  defp status_tone(:degraded), do: "text-warning"
  defp status_tone(:destroyed), do: "text-error"
  defp status_tone(_), do: "text-base-content/60"

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header current_user={@user} />

      <main class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60">{@org.name}</p>
        <h1 class="display text-3xl md:text-4xl tracking-tight mt-1">
          {@brain.name}
        </h1>
        <p class={"mt-3 text-sm #{status_tone(@status)}"}>
          {status_label(@status)}
        </p>

        <section class="mt-12 rounded-lg border border-base-content/10 p-8">
          <h2 class="display text-xl">Talk to your brain</h2>
          <p :if={@status == :running} class="mt-2 text-sm text-base-content/60">
            Chat interface lands in the next build. The runtime is alive.
          </p>
          <p :if={@status == :provisioning} class="mt-2 text-sm text-base-content/60">
            Your brain is still spinning up. Refresh in a minute.
          </p>
          <p :if={@status == :no_machine} class="mt-2 text-sm text-base-content/60">
            The machine record hasn't been created yet — checkout may not have
            completed. If you just paid, refresh in a few seconds.
          </p>
          <p
            :if={@status in [:degraded, :stopped, :destroyed]}
            class="mt-2 text-sm text-base-content/60"
          >
            The runtime isn't healthy. Operator help needed.
          </p>
          <p
            :if={@status in [:pending, :provisioning] == false and @status == :pending}
            class="mt-2 text-sm text-base-content/60"
          >
            Queued for provisioning.
          </p>
        </section>

        <.link
          navigate={~p"/workspace"}
          class="mt-10 inline-block text-sm opacity-60 hover:opacity-100"
        >
          ← Your brains
        </.link>
      </main>
    </div>
    """
  end
end
