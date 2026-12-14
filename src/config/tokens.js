// The claims that say who a session token comes from, who it is for and what it may be used as.
export const TOKEN_ISSUER = 'eotha.meta-service';
export const META_AUDIENCE = 'eotha.meta-service';
// The engine's name in `aud`. Put in a token only with SESSION_TOKEN_AUDIENCE_ENABLED: an engine that sets no expected
// audience refuses every token that has an `aud`.
export const ENGINE_AUDIENCE = 'eotha.rtse';
export const SESSION_TOKEN_USE = 'session';
