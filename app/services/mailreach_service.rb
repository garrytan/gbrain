require "net/http"
require "json"

class MailreachService
  BASE_URL = "https://api.mailreach.co/api/v1".freeze

  class ApiError < StandardError
    attr_reader :response_code, :response_body

    def initialize(message, code: nil, body: nil)
      super(message)
      @response_code = code
      @response_body = body
    end
  end

  class RateLimitError < ApiError; end

  def initialize(api_key: nil)
    @api_key = api_key || Rails.application.credentials.dig(:mailreach, :api_key)
    raise "MailReach API key not configured" if @api_key.blank?
  end

  # POST /v1/spam_tests { seedlist: 1 }
  # Returns hash with:
  #   public_id      — test ID for GET requests
  #   results        — array of seed addresses [{email:, provider:, received_in:, ...}]
  #   completed      — boolean
  #   score/btob_score/btoc_score — null until complete
  def create_spam_test
    post("/spam_tests", { seedlist: 1 })
  end

  # GET /v1/spam_tests
  # Returns array of all spam test objects
  def list_spam_tests(page: 0)
    response = get("/spam_tests?page=#{page}")
    response.is_a?(Hash) ? response["spam_tests"] || [] : Array(response)
  end

  # GET /v1/spam_tests/{public_id}
  # Returns same structure as create, with received_in populated when complete
  def get_spam_test(public_id)
    get("/spam_tests/#{public_id}")
  end

  private

  def get(path)
    uri = URI("#{BASE_URL}#{path}")
    request = Net::HTTP::Get.new(uri)
    execute(uri, request)
  end

  def post(path, body = {})
    uri = URI("#{BASE_URL}#{path}")
    request = Net::HTTP::Post.new(uri)
    request.body = body.to_json
    execute(uri, request)
  end

  def execute(uri, request)
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.open_timeout = 10
    http.read_timeout = 30

    # NOTE: MailReach expects "Bearer" prefix even on X-Api-Key (confirmed working)
    request["X-Api-Key"] = "Bearer #{@api_key}"
    request["Content-Type"] = "application/json"

    response = begin
      http.request(request)
    rescue Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED, Errno::ECONNRESET => e
      raise ApiError.new("MailReach network error: #{e.message}")
    end

    case response
    when Net::HTTPSuccess, Net::HTTPCreated
      JSON.parse(response.body)
    when Net::HTTPTooManyRequests
      raise RateLimitError.new("MailReach rate limited", code: response.code, body: response.body)
    else
      body = begin
        JSON.parse(response.body)
      rescue StandardError
        { "error" => response.body }
      end
      raise ApiError.new("MailReach API error: #{response.code} - #{body}", code: response.code, body: response.body)
    end
  end
end
