Rails.application.routes.draw do
  devise_for :users, controllers: { omniauth_callbacks: "users/omniauth_callbacks",
                                    registrations: "users/registrations"
                                  }
  root to: "homes#top"

  resources :message_categories, only: %i[index new create edit update destroy] do
    get :copy, on: :member
    collection do
      post :reorder
      # カテゴリから選ぶまばたきスキャン画面（カテゴリ → 項目の 2 段）: GET /message_categories/blink_scan
      get :blink_scan, to: "category_blink_scans#show"
    end
    # まばたきスキャン画面: GET /message_categories/:message_category_id/blink_scan
    resource :blink_scan, only: %i[show]
    resources :flow_items, only: %i[index new create edit update destroy] do
      get :confirm, on: :member
      collection { post :reorder }
    end
  end

  get  "detail_flows/:flow_item_key/step/:step_index",
      to: "detail_flows#show",
      as: :detail_flow_step

  post "detail_flows/:flow_item_key/step/:step_index",
      to: "detail_flows#submit",
      as: :detail_flow_step_submit

  resources :message_logs, only: %i[index create]
  # 文字盤（あいうえお表）で作った文の記録（JSON だけ・ログイン中だけ）: POST /kana_messages
  resources :kana_messages, only: %i[create]
  # 文字盤（あいうえお表）の画面: GET /kana_board。入口のリンクはまだ置かない
  resource :kana_board, only: %i[show]

  resource :analytics, only: [ :show ]

  resource :ai_summary, only: [ :create ]

  resource :message_completion, only: %i[show]

  resource :settings, only: %i[show]

  get "/guide", to: "pages#guide", as: :guide
  get "/terms", to: "pages#terms", as: :terms
  get "/privacy_policy", to: "pages#privacy_policy", as: :privacy_policy

  resources :feedbacks, only: %i[new create]

  namespace :admin do
    resources :feedbacks, only: %i[index show], param: :key do
      resources :screenshots, only: %i[show], param: :signed_id, controller: "feedback_screenshots"
    end
  end

  # --- 以下はRails標準の補助機能 ---
  get "up" => "rails/health#show", as: :rails_health_check
  get "service-worker" => "rails/pwa#service_worker", as: :pwa_service_worker
  get "manifest" => "rails/pwa#manifest", as: :pwa_manifest

  if Rails.env.development?
    mount LetterOpenerWeb::Engine, at: "/letter_opener"
  end
end
