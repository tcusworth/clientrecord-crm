declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    BUCKET: R2Bucket;
    APP_URL?: string;
    RESEND_API_KEY?: string;
    RESEND_FROM_EMAIL?: string;
    RESEND_WEBHOOK_SECRET?: string;
    CRM_ALLOWED_EMAILS?: string;
    CRM_TOKEN_ENCRYPTION_KEY?: string;
    CF_ACCESS_TEAM_DOMAIN?: string;
    CF_ACCESS_AUD?: string;
    CF_ACCESS_ENFORCED?: string;
    TRUST_PLATFORM_IDENTITY_HEADERS?: string;
    MS_CLIENT_ID?: string;
    MS_CLIENT_SECRET?: string;
    MS_TENANT_ID?: string;
    GOOGLE_CLIENT_ID?: string;
    GOOGLE_CLIENT_SECRET?: string;
    OPENAI_API_KEY?: string;
    APOLLO_API_KEY?: string;
    QUICKBOOKS_CLIENT_ID?: string;
    QUICKBOOKS_CLIENT_SECRET?: string;
    QUICKBOOKS_ENVIRONMENT?: string;
    QUICKBOOKS_DEFAULT_ITEM_ID?: string;
    DEV_AUTHORIZE_AS?: string;
    OAUTH_KV?: KVNamespace;
    OAUTH_PROVIDER?: unknown;
  }
}
