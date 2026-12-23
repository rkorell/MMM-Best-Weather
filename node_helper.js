/**
 * @file node_helper.js
 * @author Dr. Ralf Korell (2025)
 * @license MIT
 * @description Node helper for MMM-Best-Weather. Handles fetching weather data from Open-Meteo,
 *              calculating an HCI-adapted "best weather" score for multiple cities, determining the TOP1 city,
 *              and dynamically calculating the update interval based on API limits.
 *
 * @changelog
 *   2025-09-28 15:10 UTC: Added module header and translated comments to English.
 *                        Implemented dynamic update interval calculation based on 'openmeteoMaxQueriesPerDay'.
 *                        Defined MIN_UPDATE_INTERVAL and MAX_UPDATE_INTERVAL constants.
 *                        The calculated interval is now sent to the main module.
 *   2025-09-28 15:15 UTC: Adjusted dynamic update interval calculation to round down to the nearest multiple of 10
 *                        for 'updatesPerDay' to provide a more conservative buffer against API limits.
 *   2025-09-28 15:25 UTC: Refined the log message for the dynamic update interval calculation to include
 *                        Max Queries, City Count, calculated Update Interval, and Resulting Number of Queries.
 *   2025-09-28 16:00 UTC: Implemented statistics file writing:
 *                        - Added 'humidity', 'cloudCover', 'precipitation', 'windSpeed' to internal 'top1CityData' for logging.
 *                        - Writes TOP1 city data to a CSV file (append mode) if 'statisticsFileName' is configured.
 *                        - Includes timestamp, city name, weather code, temperature, humidity, cloud cover, precipitation, wind speed, and score.
 *                        - Writes header row only if file is newly created.
 *                        - Implemented error handling for file operations.
 *   2026-02-08 13:30 UTC: Replaced linear score formula with HCI-adapted scoring
 *                        (Gaussian thermal comfort, cloud aesthetic, physical precipitation/wind, WC override).
 *                        Added apparent_temperature to API call. Extended CSV format with sub-scores.
 *   2026-02-19: Added level-based logging (DebugLevel config parameter).
 *              Replaced all console.log/error/warn with _log() helper using BestWeather prefix.
 *   2026-04-08: AP-40: Adaptive 429 handling with binary jump recovery, night pause
 *              (sunrise/sunset via SunCalc), poll window-based interval calculation,
 *              and fetch timestamp in payload.
 */

const NodeHelper = require("node_helper");
const Log = require("logger");
const fetch = require("node-fetch"); // For API requests
const SunCalc = require("suncalc"); // For sunrise/sunset calculations
const fs = require("fs").promises; // For reading/writing file content
const path = require("path");

// Constants for minimum and maximum update intervals (in milliseconds)
const MIN_UPDATE_INTERVAL = 60 * 1000; // 1 minute
const MAX_UPDATE_INTERVAL = 24 * 60 * 60 * 1000; // 24 hours
const HTTP_TIMEOUT = 15 * 1000; // 15s timeout for API requests
const RETRY_DELAY = 60 * 1000; // 60s retry on error (normal operation)
const INITIAL_RETRY_DELAY = 2 * 1000; // 2s retry until first successful fetch

// Adaptive rate limit constants
const DEFAULT_WEATHER_BUDGET = 432; // Reserved for default weather module (288 + 144)
const CONCURRENT_LIMIT_RETRY = 5 * 60 * 1000; // 5 min retry on concurrent request limit
const UTC_MIDNIGHT_BUFFER = 60 * 1000; // 1 min buffer after UTC midnight
const RATE_LIMIT_STATE_FILE = ".rate_limit_state.json";
const DAYLIGHT_BUFFER = 60 * 60 * 1000; // 1h buffer before sunrise / after sunset

module.exports = NodeHelper.create({
    // Store the loaded city data
    cities: [],

    // Tracks whether at least one successful fetch has completed
    hasData: false,

    // Cached last successful WEATHER_DATA payload for instant re-send on browser reload
    lastWeatherPayload: null,

    // Debug level: default DEBUG until config arrives from frontend
    debugLevel: "DEBUG",

    // Adaptive rate limit: null = use config value, number = empirically detected limit
    adaptiveMaxQueries: null,

    // Sleep mode after 429 daily limit
    sleeping: false,
    sleepStartUtcDate: null,
    snifferTimer: null,

    // Level-based logging helper
    _log: function(level, msg) {
        const levels = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 };
        const configLevel = levels[this.debugLevel] !== undefined ? levels[this.debugLevel] : 3;
        if (levels[level] <= configLevel) {
            const prefix = `BestWeather [${level}]:`;
            if (level === "ERROR") Log.error(prefix, msg);
            else Log.log(prefix, msg);
        }
    },

    start: async function() {
        this._log("INFO", `start() called, path=${this.path}`);
        try {
            const citiesFilePath = this.path + "/cities.json";
            const citiesData = await fs.readFile(citiesFilePath, "utf8");
            this.cities = JSON.parse(citiesData);
            this._log("INFO", `Loaded ${this.cities.length} cities from ${citiesFilePath}`);
        } catch (error) {
            this._log("ERROR", `Failed to load cities.json: ${error.message}`);
            // Do NOT call sendSocketNotification here — no browser client connected yet
        }
    },

    socketNotificationReceived: function(notification, payload) {
        this._log("DEBUG", `Received notification: ${notification}`);
        if (notification === "START_WEATHER_POLL") {
            if (this.config) {
                this._log("INFO", "START_WEATHER_POLL: already polling (browser reload)");
                if (this.lastWeatherPayload) {
                    this._log("INFO", "Re-sending cached weather data to frontend");
                    this.sendSocketNotification("WEATHER_DATA", this.lastWeatherPayload);
                }
                return;
            }
            this.config = payload;
            if (payload && payload.DebugLevel) {
                this.debugLevel = payload.DebugLevel;
            }
            // Initialize async: load rate limit state, send cached CSV data, then start polling
            this.initAndStartPolling(payload).catch(error => {
                this._log("ERROR", `initAndStartPolling crashed: ${error.message}\n${error.stack}`);
                this.pollWeather();
            });
        }
    },

    initAndStartPolling: async function(config) {
        this._log("INFO", "initAndStartPolling entered");
        try {
            await this.loadRateLimitState();
            await this.sendLastCsvData(config);
        } catch (error) {
            this._log("ERROR", `Init error: ${error.message}`);
        }
        this._log("INFO", "Config received, starting poll cycle");
        this.pollWeather();
    },

    // --- CSV recovery: send last known data to frontend on startup ---

    sendLastCsvData: async function(config) {
        if (!config.statisticsFileName) return;
        try {
            const statsFilePath = this.path + "/" + config.statisticsFileName;
            const data = await fs.readFile(statsFilePath, "utf8");
            const lines = data.trim().split("\n");
            if (lines.length <= 1) return; // Only header

            const lastLine = lines[lines.length - 1];
            const fields = lastLine.split(";");
            // Timestamp;City;WeatherCode;Temperature;ApparentTemperature;Humidity;CloudCover;Precipitation;WindSpeed;TC;A;P;WC_Override;Score
            if (fields.length < 14) return;

            const cityName = fields[1];
            const weatherCode = parseInt(fields[2], 10);
            const temperature = parseFloat(fields[3]);
            const apparentTemperature = parseFloat(fields[4]);
            const score = parseFloat(fields[13]);

            // Find city coordinates for isDay calculation
            const city = this.cities.find(c => c.city === cityName);
            let isDay = true;
            if (city) {
                const now = new Date();
                const times = SunCalc.getTimes(now, city.lat, city.lon);
                isDay = now > times.sunrise && now < times.sunset;
            }

            // Parse the CSV timestamp for fetchTime
            const timestamp = fields[0]; // "DD.MM.YYYY HH:MM"
            const tsParts = timestamp.split(" ");
            const dateParts = tsParts[0].split(".");
            const timeParts = tsParts[1].split(":");
            const csvDate = new Date(
                parseInt(dateParts[2], 10), parseInt(dateParts[1], 10) - 1, parseInt(dateParts[0], 10),
                parseInt(timeParts[0], 10), parseInt(timeParts[1], 10)
            );

            this.lastWeatherPayload = {
                cityName: cityName,
                temperature: temperature,
                apparentTemperature: apparentTemperature,
                weatherCode: weatherCode,
                score: score,
                isDay: isDay,
                weatherIconClass: this.getWeatherIcon(weatherCode, isDay),
                fetchTime: csvDate.toISOString()
            };
            this.sendSocketNotification("WEATHER_DATA", this.lastWeatherPayload);
            this.hasData = true;
            this._log("INFO", `Sent last CSV data to frontend: ${cityName}, ${temperature}°C (from ${timestamp})`);
        } catch (error) {
            this._log("WARN", `Could not load last CSV data: ${error.message}`);
        }
    },

    // --- Rate limit state management ---

    getRateLimitStatePath: function() {
        return path.join(this.path, RATE_LIMIT_STATE_FILE);
    },

    loadRateLimitState: async function() {
        if (!this.config.useBinaryJump) {
            // No binary jump: clean up flag file if present, use config limit
            await this.deleteRateLimitState();
            this.adaptiveMaxQueries = null;
            return;
        }

        try {
            const data = await fs.readFile(this.getRateLimitStatePath(), "utf8");
            const state = JSON.parse(data);
            const todayUtc = this.getUtcDateString(new Date());

            if (state.utcDate === todayUtc) {
                // Same UTC day: use the detected limit
                this.adaptiveMaxQueries = state.detectedLimit;
                this._log("INFO", `Rate limit state loaded: limit=${state.detectedLimit}, consecutiveOkDays=${state.consecutiveOkDays}`);
            } else {
                // New UTC day: apply binary jump
                const daysSinceLimit = this.utcDayDifference(state.utcDate, todayUtc);
                if (daysSinceLimit === 1 && state.consecutiveOkDays >= 0) {
                    // Yesterday had a rate limit or was a recovery day — apply binary jump
                    const newConsecutiveOkDays = state.consecutiveOkDays + 1;
                    const jumpedLimit = state.detectedLimit * Math.pow(2, newConsecutiveOkDays);

                    if (jumpedLimit >= (this.config ? this.config.openmeteoMaxQueriesPerDay || 5000 : 5000)) {
                        // Recovered: delete flag file
                        await this.deleteRateLimitState();
                        this.adaptiveMaxQueries = null;
                        this._log("INFO", `Binary jump complete: limit restored to config value, flag file deleted`);
                    } else {
                        this.adaptiveMaxQueries = jumpedLimit;
                        await this.saveRateLimitState(state.detectedLimit, newConsecutiveOkDays);
                        this._log("INFO", `Binary jump day ${newConsecutiveOkDays}: limit raised to ${jumpedLimit}`);
                    }
                } else if (daysSinceLimit > 1) {
                    // More than one day gap — assume limits are back to normal
                    await this.deleteRateLimitState();
                    this.adaptiveMaxQueries = null;
                    this._log("INFO", "Rate limit state expired (>1 day gap), reverting to config limit");
                }
            }
        } catch {
            // No flag file or parse error — normal operation
            this.adaptiveMaxQueries = null;
        }
    },

    saveRateLimitState: async function(detectedLimit, consecutiveOkDays) {
        const state = {
            detectedLimit: detectedLimit,
            utcDate: this.getUtcDateString(new Date()),
            consecutiveOkDays: consecutiveOkDays,
            writtenAt: new Date().toISOString()
        };
        try {
            await fs.writeFile(this.getRateLimitStatePath(), JSON.stringify(state, null, 2), "utf8");
            this._log("DEBUG", `Rate limit state saved: ${JSON.stringify(state)}`);
        } catch (error) {
            this._log("ERROR", `Failed to save rate limit state: ${error.message}`);
        }
    },

    deleteRateLimitState: async function() {
        try {
            await fs.unlink(this.getRateLimitStatePath());
            this._log("DEBUG", "Rate limit state file deleted");
        } catch {
            // File didn't exist — that's fine
        }
    },

    // --- UTC date helpers ---

    getUtcDateString: function(date) {
        return date.toISOString().substring(0, 10); // "YYYY-MM-DD"
    },

    utcDayDifference: function(dateStr1, dateStr2) {
        const d1 = new Date(dateStr1 + "T00:00:00Z");
        const d2 = new Date(dateStr2 + "T00:00:00Z");
        return Math.round((d2 - d1) / (24 * 60 * 60 * 1000));
    },

    msUntilUtcMidnight: function() {
        const now = new Date();
        const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
        return tomorrow.getTime() - now.getTime();
    },

    // --- CSV parser for today's poll count ---

    countTodayUtcEntries: async function(statsFilePath) {
        try {
            const data = await fs.readFile(statsFilePath, "utf8");
            const lines = data.trim().split("\n");
            if (lines.length <= 1) return 0; // Only header or empty

            const todayUtc = new Date();
            const todayUtcDate = todayUtc.getUTCDate();
            const todayUtcMonth = todayUtc.getUTCMonth(); // 0-based
            const todayUtcYear = todayUtc.getUTCFullYear();

            let count = 0;
            for (let i = lines.length - 1; i >= 1; i--) {
                const line = lines[i];
                const semicolonIdx = line.indexOf(";");
                if (semicolonIdx === -1) continue;

                const timestamp = line.substring(0, semicolonIdx); // "DD.MM.YYYY HH:MM"
                const parts = timestamp.split(" ");
                if (parts.length < 2) continue;

                const dateParts = parts[0].split(".");
                if (dateParts.length !== 3) continue;

                const day = parseInt(dateParts[0], 10);
                const month = parseInt(dateParts[1], 10) - 1; // 0-based
                const year = parseInt(dateParts[2], 10);
                const timeParts = parts[1].split(":");
                const hour = parseInt(timeParts[0], 10);
                const minute = parseInt(timeParts[1], 10);

                // CSV timestamps are in local time — convert to UTC for comparison
                const localDate = new Date(year, month, day, hour, minute);
                if (localDate.getUTCFullYear() === todayUtcYear &&
                    localDate.getUTCMonth() === todayUtcMonth &&
                    localDate.getUTCDate() === todayUtcDate) {
                    count++;
                } else if (localDate < new Date(Date.UTC(todayUtcYear, todayUtcMonth, todayUtcDate))) {
                    // Past UTC date — stop scanning (CSV is chronological)
                    break;
                }
            }
            return count;
        } catch {
            return 0; // File not found or read error
        }
    },

    // --- Daylight window calculation ---

    getPollWindow: function(config) {
        const now = new Date();
        const sunTimes = SunCalc.getTimes(now, config.lat, config.lon);
        const pollStart = new Date(sunTimes.sunrise.getTime() - DAYLIGHT_BUFFER);
        const pollEnd = new Date(sunTimes.sunset.getTime() + DAYLIGHT_BUFFER);
        return { pollStart, pollEnd, sunrise: sunTimes.sunrise, sunset: sunTimes.sunset };
    },

    getTomorrowPollStart: function(config) {
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        const sunTimes = SunCalc.getTimes(tomorrow, config.lat, config.lon);
        return new Date(sunTimes.sunrise.getTime() - DAYLIGHT_BUFFER);
    },

    // --- Main poll function ---

    pollWeather: async function() {
        const config = this.config;
        let nextPollDelay = this.hasData ? RETRY_DELAY : INITIAL_RETRY_DELAY;

        try {
            this._log("DEBUG", `pollWeather called, ${this.cities.length} cities`);

            if (this.cities.length === 0) {
                throw new Error("No cities loaded, cannot fetch weather data");
            }

            // Check for UTC day change and apply binary jump if needed
            await this.checkDayChangeAndRecover();

            // 1. Prepare latitudes and longitudes for the Open-Meteo API
            const latitudes = this.cities.map(city => city.lat).join(",");
            const longitudes = this.cities.map(city => city.lon).join(",");

            // 2. Construct the Open-Meteo API URL (with apparent_temperature for HCI scoring)
            const openMeteoUrl = `https://api.open-meteo.com/v1/forecast?latitude=${latitudes}&longitude=${longitudes}&current=temperature_2m,apparent_temperature,weathercode,precipitation,cloud_cover,relative_humidity_2m,wind_speed_10m`;

            this._log("DEBUG", `API URL: ${openMeteoUrl.substring(0, 120)}...`);

            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), HTTP_TIMEOUT);
            const response = await fetch(openMeteoUrl, { signal: controller.signal });
            clearTimeout(timeout);

            // Handle HTTP 429 specifically
            if (response.status === 429) {
                const errorBody = await response.text();
                let reason = "";
                try {
                    reason = JSON.parse(errorBody).reason || "";
                } catch { reason = errorBody; }

                if (reason.toLowerCase().includes("daily")) {
                    await this.handleDailyLimitReached(config);
                    return; // handleDailyLimitReached schedules next poll
                } else {
                    // "Too many concurrent requests" or other 429
                    this._log("WARN", `Concurrent/transient rate limit: ${reason}. Retrying in ${CONCURRENT_LIMIT_RETRY / 60000} min`);
                    nextPollDelay = CONCURRENT_LIMIT_RETRY;
                    this.scheduleNextPoll(nextPollDelay, config);
                    return;
                }
            }

            if (!response.ok) {
                const errorText = await response.text();
                throw new Error(`Open-Meteo API error: ${response.statusText} - ${errorText}`);
            }
            const openMeteoResponse = await response.json();
            this._log("DEBUG", `API response: ${Array.isArray(openMeteoResponse) ? openMeteoResponse.length : 'single'} entries received`);

            // 3. HCI-adapted score calculation and determination of the TOP1 city
            if (!Array.isArray(openMeteoResponse) || openMeteoResponse.length !== this.cities.length) {
                throw new Error(`Invalid API response structure: isArray=${Array.isArray(openMeteoResponse)}, length=${Array.isArray(openMeteoResponse) ? openMeteoResponse.length : 'N/A'}, expected=${this.cities.length}`);
            }

            let bestScore = -Infinity;
            let top1CityData = null;
            const numCities = this.cities.length;

            // HCI configuration parameters with defaults
            const tOpt = config.tOpt !== undefined ? config.tOpt : 22;
            const sigma = config.sigma !== undefined ? config.sigma : 10;
            const wcOverrides = config.wcOverrides || {};

            for (let i = 0; i < numCities; i++) {
                const city = this.cities[i];
                const cityWeatherResponse = openMeteoResponse[i];

                // Check if the weather response for this city is valid
                if (!cityWeatherResponse || !cityWeatherResponse.current || cityWeatherResponse.current.temperature_2m === undefined) {
                    this._log("WARN", `Missing 'current' data for city index ${i} (${city.city}), skipping`);
                    continue;
                }

                // Extract weather data
                const temp = cityWeatherResponse.current.temperature_2m;
                const apparentTemp = cityWeatherResponse.current.apparent_temperature;
                const weatherCode = cityWeatherResponse.current.weathercode;
                const precipitation = cityWeatherResponse.current.precipitation;
                const cloudCover = cityWeatherResponse.current.cloud_cover;
                const humidity = cityWeatherResponse.current.relative_humidity_2m;
                const windSpeed = cityWeatherResponse.current.wind_speed_10m;

                // --- Thermal Comfort (40%) — Gaussian bell curve around T_opt ---
                const TC = 10 * Math.exp(-0.5 * Math.pow((apparentTemp - tOpt) / sigma, 2));

                // --- Aesthetic (20%) — Cloud cover rating (research: 10-20% optimal) ---
                let A;
                if (cloudCover <= 20) {
                    A = 9 + cloudCover / 20;
                } else if (cloudCover <= 50) {
                    A = 10 - (cloudCover - 20) * 0.1;
                } else {
                    A = 7 - (cloudCover - 50) * 0.1;
                }

                // --- Physical (40%) — Precipitation + Wind, worse value dominates ---
                const pRain = Math.max(0, Math.min(10, 10 - precipitation * 3));
                const pWind = Math.max(0, Math.min(10, 10 - windSpeed * 0.2));
                const P = Math.min(pRain, pWind);

                // --- Weather Code Override (multiplier) ---
                const wcOverride = this.getWeatherCodeOverride(weatherCode, wcOverrides);

                // --- HCI Score (0-100) ---
                const score = (0.4 * TC + 0.2 * A + 0.4 * P) * 10 * wcOverride;

                if (score > bestScore) {
                    bestScore = score;
                    top1CityData = {
                        name: city.city,
                        temperature: temp,
                        apparentTemperature: apparentTemp,
                        weatherCode: weatherCode,
                        latitude: city.lat,
                        longitude: city.lon,
                        score: score,
                        // Sub-scores for statistics
                        tc: TC,
                        aesthetic: A,
                        physical: P,
                        wcOverride: wcOverride,
                        // Raw data for statistics
                        humidity: humidity,
                        cloudCover: cloudCover,
                        precipitation: precipitation,
                        windSpeed: windSpeed
                    };
                }
            }

            if (!top1CityData) {
                throw new Error("Could not determine TOP1 city from API response");
            }

            // 4. Determine day or night for the TOP1 city
            let isDayForTop1 = true;
            if (top1CityData.latitude !== null && top1CityData.longitude !== null) {
                const now = new Date();
                const times = SunCalc.getTimes(now, top1CityData.latitude, top1CityData.longitude);
                isDayForTop1 = now > times.sunrise && now < times.sunset;
            } else {
                this._log("WARN", "Could not determine day/night for TOP1 city, defaulting to day");
            }

            // 5. Calculate dynamic update interval (using poll window, not 24h)
            const effectiveMaxQueries = this.adaptiveMaxQueries || config.openmeteoMaxQueriesPerDay || 5000;
            const numCitiesToQuery = this.cities.length;

            let calculatedUpdateIntervalMs;
            let resultingNumberOfQueriesPerDay = 0;

            if (numCitiesToQuery > 0) {
                let updatesPerDayCandidate = Math.floor(effectiveMaxQueries / numCitiesToQuery);
                updatesPerDayCandidate = Math.floor(updatesPerDayCandidate / 10) * 10;
                if (updatesPerDayCandidate === 0) {
                    updatesPerDayCandidate = 1;
                }

                // Poll window: only daylight hours (sunrise - 1h to sunset + 1h)
                const { pollStart, pollEnd } = this.getPollWindow(config);
                const pollWindowMs = pollEnd.getTime() - pollStart.getTime();
                const pollWindowMinutes = pollWindowMs / 60000;

                const intervalInMinutes = pollWindowMinutes / updatesPerDayCandidate;
                calculatedUpdateIntervalMs = intervalInMinutes * 60 * 1000;

                resultingNumberOfQueriesPerDay = updatesPerDayCandidate * numCitiesToQuery;
            } else {
                this._log("WARN", "No cities configured, using MAX_UPDATE_INTERVAL");
                calculatedUpdateIntervalMs = MAX_UPDATE_INTERVAL;
            }

            calculatedUpdateIntervalMs = Math.max(MIN_UPDATE_INTERVAL, calculatedUpdateIntervalMs);
            calculatedUpdateIntervalMs = Math.min(MAX_UPDATE_INTERVAL, calculatedUpdateIntervalMs);

            const limitSource = this.adaptiveMaxQueries ? `adaptive:${effectiveMaxQueries}` : `config:${effectiveMaxQueries}`;
            this._log("INFO", `Update interval: ${(calculatedUpdateIntervalMs / 1000).toFixed(0)}s (${resultingNumberOfQueriesPerDay} queries/day, ${limitSource})`);

            // 6. Write statistics to file if configured
            if (config.statisticsFileName) {
                const statsFilePath = this.path + "/" + config.statisticsFileName;
                const now = new Date();
                const timestamp = `${now.getDate().toString().padStart(2, '0')}.${(now.getMonth() + 1).toString().padStart(2, '0')}.${now.getFullYear()} ${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;

                // Extended CSV line with sub-scores
                const csvLine = `${timestamp};${top1CityData.name};${top1CityData.weatherCode};${top1CityData.temperature};${top1CityData.apparentTemperature};${top1CityData.humidity};${top1CityData.cloudCover};${top1CityData.precipitation};${top1CityData.windSpeed};${top1CityData.tc.toFixed(2)};${top1CityData.aesthetic.toFixed(2)};${top1CityData.physical.toFixed(2)};${top1CityData.wcOverride.toFixed(2)};${top1CityData.score.toFixed(1)}\n`;

                try {
                    const fileExists = await fs.access(statsFilePath, fs.constants.F_OK)
                        .then(() => true)
                        .catch(() => false);

                    if (!fileExists) {
                        const header = "Timestamp;City;WeatherCode;Temperature;ApparentTemperature;Humidity;CloudCover;Precipitation;WindSpeed;TC;A;P;WC_Override;Score\n";
                        await fs.writeFile(statsFilePath, header, { encoding: 'utf8' });
                    }
                    await fs.appendFile(statsFilePath, csvLine, { encoding: 'utf8' });
                    this._log("DEBUG", `Stats appended to ${config.statisticsFileName}`);
                } catch (statsError) {
                    this._log("ERROR", `Error writing statistics to ${statsFilePath}: ${statsError.message}`);
                    // Statistics error is non-fatal, continue with sending data
                }
            }

            // 7. Send the TOP1 city data to the frontend (with fetch timestamp)
            this._log("INFO", `TOP1: ${top1CityData.name}, score=${top1CityData.score.toFixed(1)}, temp=${top1CityData.temperature}°C`);
            this.lastWeatherPayload = {
                cityName: top1CityData.name,
                temperature: top1CityData.temperature,
                apparentTemperature: top1CityData.apparentTemperature,
                weatherCode: top1CityData.weatherCode,
                score: top1CityData.score,
                isDay: isDayForTop1,
                weatherIconClass: this.getWeatherIcon(top1CityData.weatherCode, isDayForTop1),
                fetchTime: new Date().toISOString()
            };
            this.sendSocketNotification("WEATHER_DATA", this.lastWeatherPayload);

            // Success: schedule next poll at calculated interval
            this.hasData = true;
            nextPollDelay = calculatedUpdateIntervalMs;

        } catch (error) {
            this._log("ERROR", `Poll failed: ${error.message}`);
            // No WEATHER_ERROR to frontend — last good data stays displayed
            // nextPollDelay remains RETRY_DELAY
        }

        this.scheduleNextPoll(nextPollDelay, config);
    },

    // Schedule next poll, applying night pause if applicable
    scheduleNextPoll: function(nextPollDelay, config) {
        const now = new Date();
        const { pollStart, pollEnd } = this.getPollWindow(config);

        if (now >= pollEnd) {
            // Night: sleep until tomorrow's sunrise - 1h
            const tomorrowPollStart = this.getTomorrowPollStart(config);
            nextPollDelay = tomorrowPollStart.getTime() - now.getTime();
            const wakeTime = tomorrowPollStart.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
            this._log("INFO", `Night pause until ${wakeTime} (sunrise - 1h)`);
        } else if (now < pollStart) {
            // Before poll window (e.g., after UTC midnight reset but before sunrise - 1h)
            nextPollDelay = pollStart.getTime() - now.getTime();
            const wakeTime = pollStart.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
            this._log("INFO", `Before sunrise, next poll at ${wakeTime}`);
        }

        this._log("INFO", `Next poll in ${(nextPollDelay / 1000).toFixed(0)}s`);
        this.pollTimer = setTimeout(() => this.pollWeather(), nextPollDelay);
    },

    // Handle HTTP 429 "Daily API request limit exceeded"
    handleDailyLimitReached: async function(config) {
        const numCities = this.cities.length;
        let todayPolls = 0;

        if (config.statisticsFileName) {
            const statsFilePath = this.path + "/" + config.statisticsFileName;
            todayPolls = await this.countTodayUtcEntries(statsFilePath);
        }

        const detectedLimit = todayPolls * numCities + DEFAULT_WEATHER_BUDGET;
        this.adaptiveMaxQueries = detectedLimit;

        if (config.useBinaryJump) {
            await this.saveRateLimitState(detectedLimit, 0);
        }

        this.sleeping = true;
        this.sleepStartUtcDate = this.getUtcDateString(new Date());

        const snifferMin = Math.round(config.snifferIntervalMs / 60000);
        this._log("INFO", `Daily limit reached after ${todayPolls} polls (~${todayPolls * numCities} queries). Detected limit: ~${detectedLimit}. Sniffer active every ${snifferMin}min.`);

        this.startSniffer();
    },

    // --- Sniffer: periodic API probe during sleep mode ---

    startSniffer: function() {
        clearTimeout(this.pollTimer);
        clearTimeout(this.snifferTimer);
        this.scheduleNextSniff();
    },

    scheduleNextSniff: function() {
        const config = this.config;
        const now = new Date();
        const { pollStart, pollEnd } = this.getPollWindow(config);
        let delay;

        if (now >= pollEnd) {
            const tomorrowPollStart = this.getTomorrowPollStart(config);
            delay = tomorrowPollStart.getTime() - now.getTime();
            const wakeTime = tomorrowPollStart.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
            this._log("INFO", `Night, sniffer paused until ${wakeTime}`);
        } else if (now < pollStart) {
            delay = pollStart.getTime() - now.getTime();
            const wakeTime = pollStart.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
            this._log("INFO", `Before sunrise, sniffer paused until ${wakeTime}`);
        } else {
            delay = config.snifferIntervalMs;
        }

        this.snifferTimer = setTimeout(() => this.sniff(), delay);
    },

    sniff: async function() {
        if (!this.sleeping) return;

        const config = this.config;

        // Check for UTC day change
        const todayUtc = this.getUtcDateString(new Date());
        if (todayUtc !== this.sleepStartUtcDate) {
            this._log("INFO", "UTC day change, resuming");
            this.sleeping = false;
            clearTimeout(this.snifferTimer);

            if (config.useBinaryJump) {
                await this.checkDayChangeAndRecover();
            } else {
                this.adaptiveMaxQueries = null;
                await this.deleteRateLimitState();
            }

            this.pollWeather();
            return;
        }

        // Minimal API probe: first city, one variable
        try {
            const city = this.cities[0];
            const probeUrl = `https://api.open-meteo.com/v1/forecast?latitude=${city.lat}&longitude=${city.lon}&current=temperature_2m`;

            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), HTTP_TIMEOUT);
            const response = await fetch(probeUrl, { signal: controller.signal });
            clearTimeout(timeout);

            if (response.status === 429) {
                this.scheduleNextSniff();
                return;
            }

            if (!response.ok) {
                this.scheduleNextSniff();
                return;
            }

            // Success — API is available again
            this._log("INFO", "Sniffer: API available, resuming");
            this.sleeping = false;
            clearTimeout(this.snifferTimer);

            if (config.useBinaryJump) {
                this._log("INFO", `Resuming with adaptive limit: ${this.adaptiveMaxQueries}`);
            } else {
                this.adaptiveMaxQueries = null;
                this._log("INFO", "Resuming with config limit");
            }

            this.pollWeather();

        } catch {
            // Timeout or network error — silent retry
            this.scheduleNextSniff();
        }
    },

    // Check if a new UTC day started and apply binary jump recovery
    checkDayChangeAndRecover: async function() {
        if (!this.config.useBinaryJump) return;

        try {
            const data = await fs.readFile(this.getRateLimitStatePath(), "utf8");
            const state = JSON.parse(data);
            const todayUtc = this.getUtcDateString(new Date());

            if (state.utcDate !== todayUtc) {
                // New UTC day — apply binary jump
                const newConsecutiveOkDays = state.consecutiveOkDays + 1;
                const jumpedLimit = state.detectedLimit * Math.pow(2, newConsecutiveOkDays);
                const configMax = this.config.openmeteoMaxQueriesPerDay || 5000;

                if (jumpedLimit >= configMax) {
                    await this.deleteRateLimitState();
                    this.adaptiveMaxQueries = null;
                    this._log("INFO", `Binary jump complete: limit restored to config value (${configMax}), flag file deleted`);
                } else {
                    this.adaptiveMaxQueries = jumpedLimit;
                    await this.saveRateLimitState(state.detectedLimit, newConsecutiveOkDays);
                    this._log("INFO", `Binary jump day ${newConsecutiveOkDays}: limit raised to ${jumpedLimit}`);
                }
            }
        } catch {
            // No flag file — normal operation, nothing to do
        }
    },

    getWeatherCodeOverride: function(weatherCode, overrides) {
        if (overrides && overrides[weatherCode] !== undefined) {
            return overrides[weatherCode];
        }
        // Default for unknown weather codes
        return 0.5;
    },

    getWeatherIcon: function(weatherCode, isDay) {
        switch (weatherCode) {
            case 0:  // Clear sky
                return isDay ? "wi-day-sunny" : "wi-night-clear";
            case 1:  // Mainly clear
                return isDay ? "wi-day-sunny-overcast" : "wi-night-partly-cloudy";
            case 2:  // Partly cloudy
                return isDay ? "wi-day-cloudy" : "wi-night-cloudy";
            case 3:  // Overcast
                return isDay ? "wi-day-cloudy-high" : "wi-night-cloudy-high";
            case 45: // Fog
                return isDay ? "wi-day-fog" : "wi-night-fog";
            case 48: // Depositing rime fog
                return isDay ? "wi-freezing-fog" : "wi-freezing-fog-night";

            // --- Drizzle ---
            case 51: // Light drizzle
                return isDay ? "wi-drizzle" : "wi-drizzle-night";
            case 53: // Moderate drizzle
                return isDay ? "wi-heavy-drizzle" : "wi-heavy-drizzle-night";
            case 55: // Dense drizzle
                return isDay ? "wi-heavy-freezing-drizzle" : "wi-heavy-freezing-drizzle-night";
            case 56: // Freezing drizzle light
                return isDay ? "wi-freezing-drizzle" : "wi-freezing-drizzle-night";
            case 57: // Freezing drizzle dense
                return isDay ? "wi-heavy-freezing-drizzle" : "wi-heavy-freezing-drizzle-night";

            // --- Rain ---
            case 61: // Rain: Slight
                return isDay ? "wi-day-rain-mix" : "wi-night-rain-mix";
            case 63: // Rain: Moderate
                return isDay ? "wi-day-rain" : "wi-night-rain";
            case 65: // Rain: Heavy
                return isDay ? "wi-day-extreme-rain-showers" : "wi-night-extreme-rain-showers";
            case 66: // Freezing Rain: Light
                return isDay ? "wi-freezing-rain" : "wi-freezing-rain-night";
            case 67: // Freezing Rain: Heavy
                return isDay ? "wi-heavy-freezing-drizzle" : "wi-heavy-freezing-drizzle-night";

            // --- Snow ---
            case 71: // Snow: Slight
                return isDay ? "wi-day-snow" : "wi-night-snow";
            case 73: // Snow: Moderate
                return isDay ? "wi-day-snow" : "wi-night-snow";
            case 75: // Snow: Heavy
                return isDay ? "wi-day-snow-wind" : "wi-night-snow-wind";
            case 77: // Snow grains
                return isDay ? "wi-day-snow" : "wi-night-snow";

            // --- Showers ---
            case 80: // Rain showers: Slight
                return isDay ? "wi-day-showers" : "wi-night-showers";
            case 81: // Rain showers: Moderate
                return isDay ? "wi-day-storm-showers" : "wi-night-storm-showers";
            case 82: // Rain showers: Violent
                return isDay ? "wi-day-extreme-rain-showers" : "wi-night-extreme-rain-showers";

            case 85: // Snow showers: Slight
                return isDay ? "wi-day-snow" : "wi-night-snow";
            case 86: // Snow showers: Heavy
                return isDay ? "wi-day-snow-wind" : "wi-night-snow-wind";

            // --- Thunderstorms ---
            case 95: // Thunderstorm: Slight or moderate
                return isDay ? "wi-day-thunderstorm" : "wi-night-thunderstorm";
            case 96: // Thunderstorm with slight hail
                return isDay ? "wi-day-hail" : "wi-night-hail";
            case 99: // Thunderstorm with heavy hail
                return isDay ? "wi-day-hail" : "wi-night-hail";

            default:
                return "wi-na";
        }
    }
});
