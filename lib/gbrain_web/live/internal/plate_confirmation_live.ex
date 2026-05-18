defmodule GBrainWeb.Internal.PlateConfirmationLive do
  @moduledoc """
  Page-based confirmation for retiring a press plate.

  Routed at `/branding/plates/:ts/:slug/confirmation`. Lists the
  files in `priv/` that reference the plate's proxy URL so the
  operator can see, before they click yes, exactly which marketing
  pages will hit a 404 once the plate is retired.

  Retirement is a **soft delete**: every file under
  `plates/<ts>/<slug>/` gets copied to `_archived/<ts>/<slug>/`,
  then the originals are removed. The proxy controller responds
  404 for the retired URL but the bytes remain recoverable by hand
  for as long as we keep `_archived/`.

  See `docs/confirmation.md` for the pattern this implements.
  """

  use GBrainWeb, :live_view

  alias GBrain.Branding.{Plate, PlateStore}
  import GBrainWeb.ConfirmationComponent

  require Logger

  @impl true
  def mount(%{"ts" => ts, "slug" => slug}, _session, socket) do
    socket =
      socket
      |> assign(:ts, ts)
      |> assign(:slug, slug)
      |> assign(:page_title, "Retire #{slug}?")
      |> load_plate(ts, slug)

    case socket.assigns[:plate] do
      nil ->
        {:ok,
         socket
         |> put_flash(:error, "No such plate.")
         |> redirect(to: ~p"/branding/plates")}

      %Plate{} ->
        references = find_references(ts, slug)

        {:ok,
         socket
         |> assign(:references, references)
         |> assign(:confirm_ready?, true)
         |> assign(:confirm_form, build_form())}
    end
  end

  defp load_plate(socket, ts, slug) do
    meta_key = PlateStore.plate_key(ts, slug, "meta.json")

    case PlateStore.get(meta_key) do
      {:ok, body} ->
        case Jason.decode(body) do
          {:ok, meta} -> assign(socket, :plate, Plate.from_meta(meta))
          _ -> assign(socket, :plate, nil)
        end

      _ ->
        assign(socket, :plate, nil)
    end
  end

  # Grep `priv/` markdown + frontmatter files for the plate's proxy
  # path prefix. Returns a list of file paths (relative to repo root)
  # that mention the plate. Anything else is a structural change to
  # this app; if you start storing plate URLs elsewhere, extend this
  # function in step with the new home.
  #
  # The prefix is `/branding/plates/<ts>/<slug>/` — three slashes deep,
  # so it can't accidentally match a sibling plate with the same ts.
  defp find_references(ts, slug) do
    needle = "/branding/plates/#{ts}/#{slug}/"

    "priv/**/*.{md,markdown,heex,html}"
    |> Path.wildcard()
    |> Enum.filter(&File.regular?/1)
    |> Enum.filter(fn path ->
      case File.read(path) do
        {:ok, body} -> String.contains?(body, needle)
        _ -> false
      end
    end)
  end

  @impl true
  def handle_event("validate", _params, socket), do: {:noreply, socket}

  @impl true
  def handle_event("confirm", %{"confirmation" => %{"answer" => answer}}, socket) do
    %{ts: ts, slug: slug} = socket.assigns
    gallery_path = ~p"/branding/plates"

    case answer do
      "yes" ->
        case retire_plate(ts, slug) do
          :ok ->
            {:noreply,
             socket
             |> put_flash(:info, "Plate #{slug} retired.")
             |> redirect(to: gallery_path)}

          {:error, reason} ->
            Logger.error("[PlateConfirmation] retire failed: #{inspect(reason)}")

            {:noreply,
             socket
             |> put_flash(:error, "Couldn't retire the plate. Check the operator log.")
             |> redirect(to: ~p"/branding/plates/#{ts}/#{slug}")}
        end

      _ ->
        {:noreply, redirect(socket, to: ~p"/branding/plates/#{ts}/#{slug}")}
    end
  end

  # Move every file under plates/<ts>/<slug>/ to
  # _archived/<ts>/<slug>/, preserving the trailing filename so the
  # archive layout mirrors the original. Order matters: copy first,
  # only then delete, so a half-complete retirement leaves the
  # plate in a usable (or at least recoverable) state.
  defp retire_plate(ts, slug) do
    prefix = "plates/#{ts}/#{slug}/"

    with {:ok, entries} <- PlateStore.list(prefix),
         :ok <- copy_all(entries, ts, slug),
         :ok <- delete_all(entries) do
      :ok
    end
  end

  defp copy_all(entries, ts, slug) do
    Enum.reduce_while(entries, :ok, fn entry, :ok ->
      filename = Path.basename(entry.key)
      archived = PlateStore.archived_key(ts, slug, filename)

      case PlateStore.copy(entry.key, archived) do
        :ok -> {:cont, :ok}
        err -> {:halt, err}
      end
    end)
  end

  defp delete_all(entries) do
    Enum.reduce_while(entries, :ok, fn entry, :ok ->
      case PlateStore.delete(entry.key) do
        :ok -> {:cont, :ok}
        err -> {:halt, err}
      end
    end)
  end

  defp build_form do
    Phoenix.HTML.FormData.to_form(%{"answer" => "yes"}, as: :confirmation)
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.confirmation
      heading={"Retire plate '#{@slug}'?"}
      subject_label="plate"
      subject_name={@slug}
      consequences={consequences(@plate, @references)}
      tone={:destructive}
      challenge={:click}
      confirm_form={@confirm_form}
      confirm_ready?={@confirm_ready?}
      confirm_label="Retire"
      cancel_label="Keep this plate"
      cancel_path={~p"/branding/plates/#{@ts}/#{@slug}"}
    >
      <:body>
        <p>
          You're about to retire a press plate from the public bucket.
        </p>
        <%= if @references == [] do %>
          <p class="mt-3 italic opacity-65">
            No files under <code class="font-mono text-[12px] not-italic">priv/</code>
            mention this plate's URL, so this retirement won't break any committed pages.
          </p>
        <% else %>
          <p class="mt-3 italic opacity-65">
            <strong class="not-italic font-medium">{length(@references)} files</strong>
            under <code class="font-mono text-[12px] not-italic">priv/</code>
            reference this plate's URL. They'll point at a 404 the moment you retire it:
          </p>
          <ul class="mt-3 space-y-1">
            <li :for={path <- @references} class="font-mono text-[12px] opacity-75">
              · {path}
            </li>
          </ul>
        <% end %>
      </:body>
    </.confirmation>
    """
  end

  defp consequences(plate, references) do
    base = [
      "The plate moves out of the gallery and the proxy returns 404 for every variant.",
      "The bytes stay in `_archived/#{plate.ts}/#{plate.slug}/` until manually purged, so a misclick is recoverable by hand."
    ]

    case references do
      [] ->
        base ++ ["Nothing in `priv/` currently references this plate's URL — safe to retire."]

      [_ | _] = refs ->
        base ++
          [
            "#{length(refs)} files under priv/ embed this plate's URL — they'll render broken images until you swap them."
          ]
    end
  end
end
