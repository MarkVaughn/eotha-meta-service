// Import before ./helpers.js: both native providers, with an iPhone client id for Google beside the web one.
import './google-env.js';

process.env.GOOGLE_NATIVE_CLIENT_IDS = 'test-ios-client-id.apps.googleusercontent.com';
process.env.APPLE_BUNDLE_ID = 'com.eotha.test';
