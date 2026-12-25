'use strict';
require('dotenv').config();

const flag = (v) => ['1', 'true', 'yes', 'on'].includes(String(v || '').trim().toLowerCase());

module.exports = {
  MOCK: flag(process.env.MOCK),
  PORT: Number(process.env.PORT) || 3000,
  GROQ_API_KEY: process.env.GROQ_API_KEY || '',
  GROQ_BASE: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
  MODEL: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
  STT_MODEL: process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo',
  STT_LANGUAGE: process.env.GROQ_STT_LANGUAGE || 'ar',
  RESTAURANT_NAME: process.env.RESTAURANT_NAME || 'مطعم تجريبي',
};
