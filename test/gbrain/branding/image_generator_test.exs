defmodule GBrain.Branding.ImageGeneratorTest do
  use ExUnit.Case, async: true

  alias GBrain.Branding.ImageGenerator

  @fake_png "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="

  setup do
    original = Application.get_env(:gbrain, :inference, [])

    on_exit(fn ->
      Application.put_env(:gbrain, :inference, original)
    end)

    Application.put_env(:gbrain, :inference, openai_api_key: "sk-proj-test-fake")
    :ok
  end

  test "default_preamble/0 returns the etched line-art style description" do
    p = ImageGenerator.default_preamble()
    assert is_binary(p)
    assert p =~ "hand-drawn"
    assert p =~ "hatching"
    assert p =~ "alpha channel"
    assert p =~ "fully transparent"
    assert p =~ "Wes Anderson"
  end

  test "generate/2 returns decoded bytes + metadata on a 200 response" do
    plug = fn conn ->
      {:ok, body, conn} = Plug.Conn.read_body(conn)
      payload = Jason.decode!(body)

      assert payload["model"] == "gpt-image-1"
      assert payload["size"] == "1536x1024"
      assert payload["quality"] == "high"
      assert payload["n"] == 1
      assert payload["prompt"] =~ "Subject: a kraken"

      auth = Plug.Conn.get_req_header(conn, "authorization") |> List.first()
      assert auth == "Bearer sk-proj-test-fake"

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.resp(200, Jason.encode!(%{"data" => [%{"b64_json" => @fake_png}]}))
    end

    assert {:ok, image} = ImageGenerator.generate("a kraken", req_options: [plug: plug])

    assert image.bytes == Base.decode64!(@fake_png)
    assert image.mime == "image/png"
    assert image.subject == "a kraken"
    assert image.model == "gpt-image-1"
    assert image.size == "1536x1024"
    assert image.quality == "high"
    assert is_integer(image.took_ms)
  end

  test "generate/2 returns :empty_prompt when subject is blank" do
    assert {:error, :empty_prompt} = ImageGenerator.generate("   ")
  end

  test "generate/2 returns :no_api_key when the key is missing" do
    Application.put_env(:gbrain, :inference, openai_api_key: "")
    assert {:error, :no_api_key} = ImageGenerator.generate("anything")
  end

  test "generate/2 surfaces OpenAI error responses" do
    plug = fn conn ->
      body = Jason.encode!(%{"error" => %{"message" => "billing limit reached"}})

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.resp(429, body)
    end

    assert {:error, {:http_error, 429, "billing limit reached"}} =
             ImageGenerator.generate("a kraken", req_options: [plug: plug])
  end

  test "generate/2 surfaces malformed responses" do
    plug = fn conn ->
      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.resp(200, Jason.encode!(%{"unexpected" => true}))
    end

    assert {:error, {:malformed_response, _}} =
             ImageGenerator.generate("a kraken", req_options: [plug: plug])
  end

  test "generate/2 honors a custom preamble" do
    plug = fn conn ->
      {:ok, body, conn} = Plug.Conn.read_body(conn)
      payload = Jason.decode!(body)
      assert payload["prompt"] =~ "Custom preamble for testing"
      assert payload["prompt"] =~ "Subject: a small owl"

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.resp(200, Jason.encode!(%{"data" => [%{"b64_json" => @fake_png}]}))
    end

    assert {:ok, _} =
             ImageGenerator.generate("a small owl",
               preamble: "Custom preamble for testing",
               req_options: [plug: plug]
             )
  end
end
