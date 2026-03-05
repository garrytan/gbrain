class Admin::UserMapsController < Admin::BaseController
  def show
  end

  # GET /admin/user_map/data?mode=users|logins
  def data
    case params[:mode]
    when "logins"
      events = LoginEvent.where.not(latitude: nil)
      points = events.pluck(:latitude, :longitude)
        .map { |lat, lng| { lat: lat.to_f, lng: lng.to_f } }
      breakdown = {
        by_city: events.where.not(city: nil).group(:city).order(count_all: :desc).count,
        by_country: events.where.not(country: nil).group(:country).order(count_all: :desc).count,
        total: LoginEvent.count,
        with_location: events.count
      }
    else # "users" — self-reported address coordinates
      users = User.not_blocked.where.not(latitude: nil)
      points = users.pluck(:latitude, :longitude)
        .map { |lat, lng| { lat: lat.to_f, lng: lng.to_f } }
      breakdown = {
        by_district: users.where.not(supervisor_district: nil).group(:supervisor_district).order(count_all: :desc).count,
        by_city: users.where.not(city: nil).group(:city).order(count_all: :desc).count,
        by_county: users.where.not(county: nil).group(:county).order(count_all: :desc).count,
        by_state: users.where.not(state: nil).group(:state).order(count_all: :desc).count,
        by_country: users.where.not(country: nil).group(:country).order(count_all: :desc).count,
        total: User.not_blocked.count,
        with_location: users.count
      }
    end

    render json: { points: points, breakdown: breakdown }
  end

  # GET /admin/user_map/users_in_bounds?north=&south=&east=&west=&mode=users|logins
  def users_in_bounds
    raw = %i[north south east west].map { |k| params[k].presence }
    unless raw.all?
      return render json: { users: [], total: 0 }
    end
    north, south, east, west = raw.map(&:to_f)

    lat_range = [south, north].min..[south, north].max
    lng_range = [west, east].min..[west, east].max

    if params[:mode] == "logins"
      user_ids = LoginEvent.where(latitude: lat_range, longitude: lng_range)
        .select(:user_id).distinct.pluck(:user_id)
      users = User.not_blocked.where(id: user_ids).includes(:membership)
    else
      users = User.not_blocked
        .where(latitude: lat_range, longitude: lng_range)
        .includes(:membership)
    end

    total = users.count
    limited = users.order(created_at: :desc).limit(50)

    render json: {
      users: limited.map { |u|
        {
          id: u.id,
          name: u.name || "No name",
          email: u.email_address,
          membership_status: u.membership&.status,
          city: u.city,
          supervisor_district: u.supervisor_district,
          url: admin_user_path(u)
        }
      },
      total: total
    }
  end

  # GET /admin/user_map/summary (Turbo Frame)
  def summary
    context = build_summary_context
    return render partial: "summary", locals: { summary: nil } if context.blank?

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    response = llm.chat(
      messages: [{ role: :user, content: "Summarize this community geographic data:\n\n#{context}" }],
      system: "You are a community analyst for Garry's List, a civic engagement platform in the Bay Area. " \
              "Summarize the geographic distribution of the community in 3-4 sentences. Highlight where the community " \
              "is concentrated, note any surprising geographic reach, and frame it in terms useful for civic engagement " \
              "(e.g., which supervisor districts, counties, or regions are well-represented). Be concise and data-driven. " \
              "Do NOT include any title or header — start directly with the content.",
      max_tokens: 300
    )

    render partial: "summary", locals: { summary: response[:content] }
  rescue => e
    Rails.logger.error("[UserMap] Summary generation failed: #{e.message}")
    render partial: "summary", locals: { summary: nil }
  end

  private

  def build_summary_context
    users = User.not_blocked.where.not(latitude: nil)
    login_events = LoginEvent.joins(:user).merge(User.not_blocked).where.not(latitude: nil)
    return nil if users.count == 0 && !login_events.exists?

    parts = []
    parts << "Total non-blocked users: #{User.not_blocked.count}"
    parts << "Users with location: #{users.count}"

    by_city = users.where.not(city: nil).group(:city).order(count_all: :desc).limit(10).count
    parts << "Top cities: #{by_city.map { |c, n| "#{c} (#{n})" }.join(', ')}" if by_city.any?

    by_county = users.where.not(county: nil).group(:county).order(count_all: :desc).limit(10).count
    parts << "Top counties: #{by_county.map { |c, n| "#{c} (#{n})" }.join(', ')}" if by_county.any?

    by_state = users.where.not(state: nil).group(:state).order(count_all: :desc).limit(10).count
    parts << "Top states: #{by_state.map { |s, n| "#{s} (#{n})" }.join(', ')}" if by_state.any?

    by_country = users.where.not(country: nil).group(:country).order(count_all: :desc).limit(5).count
    parts << "Countries: #{by_country.map { |c, n| "#{c} (#{n})" }.join(', ')}" if by_country.any?

    # SF supervisor district breakdown
    sf_users = users.where.not(supervisor_district: nil)
    if sf_users.any?
      by_district = sf_users.group(:supervisor_district).order(count_all: :desc).count
      parts << "SF Supervisor Districts: #{by_district.map { |d, n| "D#{d} (#{n})" }.join(', ')}"
    end

    # Login-based location coverage (GeoIP — covers members without geocoded addresses)
    if login_events.exists?
      parts << ""
      parts << "Login location data (#{login_events.select(:user_id).distinct.count} unique members):"
      login_cities = login_events.where.not(city: nil).group(:city).order(count_all: :desc).limit(10).count
      parts << "Top login cities: #{login_cities.map { |c, n| "#{c} (#{n})" }.join(', ')}" if login_cities.any?
      login_countries = login_events.where.not(country: nil).group(:country).order(count_all: :desc).limit(5).count
      parts << "Login countries: #{login_countries.map { |c, n| "#{c} (#{n})" }.join(', ')}" if login_countries.any?
    end

    parts.join("\n")
  end
end
