defmodule GBrainWeb.InferenceController do
  @moduledoc """
  Thin dispatcher for `/inference/<provider>/<path>` routes. Real work
  lives in `GBrainWeb.Plugs.InferenceProxy.run/2` — this file just
  binds each route to a (provider, upstream_path, endpoint_label)
  tuple.

  v1 ships two routes:
    * Anthropic Messages (`POST /inference/anthropic/v1/messages`)
    * OpenAI Embeddings (`POST /inference/openai/v1/embeddings`)

  Adding a provider/route is one new action here + one new map entry
  in `GBrain.Inference.Providers`.
  """

  use GBrainWeb, :controller

  alias GBrainWeb.Plugs.InferenceProxy

  def anthropic_messages(conn, _params) do
    InferenceProxy.run(conn,
      provider: :anthropic,
      upstream_path: "/v1/messages",
      endpoint_label: "messages"
    )
  end

  def openai_embeddings(conn, _params) do
    InferenceProxy.run(conn,
      provider: :openai,
      upstream_path: "/v1/embeddings",
      endpoint_label: "embeddings"
    )
  end
end
