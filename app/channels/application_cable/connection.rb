module ApplicationCable
  class Connection < ActionCable::Connection::Base
    identified_by :current_user

    def connect
      set_current_user || reject_unauthorized_connection
    end

    private
      def set_current_user
        if session = Session.find_by(id: cookies.signed[CookieNames.session])
          user = session.user
          if user&.admin? && session.impersonating_user_id.present?
            self.current_user = User.find_by(id: session.impersonating_user_id) || user
          else
            self.current_user = user
          end
        end
      end
  end
end
