-- The interface is translated into Afaan Oromoo and Tigrinya as well as English and Amharic.

ALTER TABLE user_preferences DROP CONSTRAINT user_preferences_language_check;
ALTER TABLE user_preferences
  ADD CONSTRAINT user_preferences_language_check CHECK (language IN ('en', 'am', 'om', 'ti'));
