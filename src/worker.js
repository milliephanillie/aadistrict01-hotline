import schedule from "./schedule.json";
import speakerSchedule from "./speakers.json";

const TIMEZONE = schedule.timezone || "America/Chicago";
const FORWARD_KEY = "forward_number";
const SCHEDULE_MODE = "schedule";
const SHIFT_HOUR = 17; // 5:00 PM Central

const TWILIO_NUMBER = "+19204322600";

const ADMIN_NUMBERS = [
  "+12066058551",
  "+19206199200",
  "+19202659049",
  "+19204618486",
  "+19203624832"
];

const GREETING_AUDIO_URL =
  "https://d362unqrwzvzrb.cloudfront.net/hotline-greeting.wav";

const TEXT_INFO_URL =
  "https://www.greenbayaa.org/text-information/";

const MEETINGS_URL =
  "https://www.greenbayaa.org/meetings/";

const EVENTS_URL =
  "https://www.greenbayaa.org/events/";

const SPEAKERS_URL =
  "https://www.greenbayaa.org/speakers/";

const SMS_KEYWORDS = [
  "MEETINGS",
  "EVENTS",
  "SPEAKERS"
];

const OPT_OUT_KEYWORDS = [
  "STOP",
  "STOPALL",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT"
];

const OPT_IN_KEYWORDS = [
  "START",
  "UNSTOP",
  "YES"
];

/* =========================================================
   CLOUDFLARE WORKER
   ========================================================= */

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      const pathname = normalizePathname(url.pathname);

      if (request.method === "GET" && pathname === "/health") {
        return jsonResponse({
          status: "ok",
          service: "Green Bay AA / AA District 01 Hotline"
        });
      }

      const params = await getRequestParams(request);

      const from = normalizePhoneNumber(params.get("From") || "");
      const digits = params.get("Digits") || "";
      const messageBody = params.get("Body") || "";
      const messageSid =
        params.get("MessageSid") ||
        params.get("SmsSid") ||
        "";
      const optOutType = (
        params.get("OptOutType") || ""
      ).toUpperCase();

      /*
       * Twilio sends MessageSid or SmsSid for incoming
       * text messages. The /sms route may also be configured
       * directly in the Twilio Messaging Service.
       */
      const isSmsRequest =
        pathname === "/sms" ||
        Boolean(messageSid);

      if (isSmsRequest) {
        return handleSms({
          from,
          messageBody,
          optOutType,
          env
        });
      }

      const isAdmin = ADMIN_NUMBERS.includes(from);

      if (pathname === "/skip-greeting") {
        return handleGreetingInput({ isAdmin, digits, env });
      }

      if (pathname === "/menu") {
        return handleMenu({
          isAdmin,
          digits,
          env
        });
      }

      if (pathname === "/admin-set-number") {
        return handleAdminSetNumber({
          isAdmin,
          digits,
          env
        });
      }

      return handleInitial({
        isAdmin,
        env
      });
    } catch (error) {
      console.error("Worker request error:", error);

      return twimlResponse(`
        <Say voice="Polly.Joanna">
          We are sorry. The hotline is temporarily unable to process your request.
          Please try again shortly.
        </Say>
      `);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      updateForwardFromSchedule(env).catch(error => {
        console.error("Scheduled forwarding update failed:", error);
      })
    );
  }
};

/* =========================================================
   REQUEST HELPERS
   ========================================================= */

async function getRequestParams(request) {
  const contentType =
    request.headers.get("Content-Type") || "";

  if (
    request.method === "POST" &&
    contentType.includes("application/x-www-form-urlencoded")
  ) {
    const bodyText = await request.text();
    return new URLSearchParams(bodyText);
  }

  const url = new URL(request.url);
  return url.searchParams;
}

function normalizePathname(pathname) {
  if (!pathname || pathname === "/") {
    return "/";
  }

  return pathname.replace(/\/+$/, "");
}

function normalizePhoneNumber(phone) {
  const cleaned = String(phone).replace(/[^\d+]/g, "");

  if (/^\+\d+$/.test(cleaned)) {
    return cleaned;
  }

  const digits = cleaned.replace(/\D/g, "");

  if (digits.length === 10) {
    return `+1${digits}`;
  }

  if (digits.length === 11 && digits.startsWith("1")) {
    return `+${digits}`;
  }

  return cleaned;
}

/* =========================================================
   SHIFT CALCULATION
   ========================================================= */

// Read the actual instant in the schedule's time zone, then represent its
// wall-clock fields in a synthetic UTC Date. Do not format/parse a localized
// string or use host-local methods: the latter can normalize skipped DST hours.
const civilFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23"
});

function getLocalNow(instant = new Date()) {
  const fields = Object.fromEntries(
    civilFormatter.formatToParts(instant)
      .filter(part => part.type !== "literal")
      .map(part => [part.type, Number(part.value)])
  );
  return new Date(Date.UTC(
    fields.year, fields.month - 1, fields.day,
    fields.hour, fields.minute, fields.second
  ));
}

// This date labels the roster day starting at 5 PM, while its UTC clock
// fields carry the current Central wall time for evaluating split shifts.
function getCurrentShiftDate(now = getLocalNow()) {
  const currentShiftDate = new Date(now);
  if (now.getUTCHours() < SHIFT_HOUR) {
    currentShiftDate.setUTCDate(currentShiftDate.getUTCDate() - 1);
  }
  return currentShiftDate;
}

function getNextShiftDate(now = getLocalNow()) {
  const currentShiftDate = getCurrentShiftDate(now);
  const currentEntry = getWeekEntryForDate(currentShiftDate);
  const shiftStart = SHIFT_HOUR * 60;
  const offsetFromStart = minutes => (minutes - shiftStart + 1440) % 1440;
  const nowOffset = offsetFromStart(
    now.getUTCHours() * 60 + now.getUTCMinutes()
  );

  // A roster day may contain a second shift at 5 AM on the next civil day.
  // Keep the roster-day label until the 5 PM handoff.
  const laterStart = (currentEntry?.shifts || [])
    .map(shift => parseTimeToMinutes(shift.start))
    .filter(minutes => Number.isFinite(minutes) &&
      offsetFromStart(minutes) > nowOffset)
    .sort((a, b) => offsetFromStart(a) - offsetFromStart(b))[0];
  const nextShiftDate = new Date(currentShiftDate);
  if (laterStart !== undefined) {
    nextShiftDate.setUTCHours(Math.floor(laterStart / 60), laterStart % 60, 0, 0);
  } else {
    nextShiftDate.setUTCDate(nextShiftDate.getUTCDate() + 1);
    nextShiftDate.setUTCHours(SHIFT_HOUR, 0, 0, 0);
  }
  return nextShiftDate;
}

// Accept a real instant, not a synthetic civil Date.
function getLocalDateKey(instant = new Date()) {
  return getLocalNow(instant).toISOString().slice(0, 10);
}

function formatSpeakerDate(dateString) {
  const [year, month, day] = dateString
    .split("-")
    .map(Number);
  const speakerDate = new Date(
    Date.UTC(year, month - 1, day)
  );
  const weekdayNames = [
    "Sun",
    "Mon",
    "Tue",
    "Wed",
    "Thu",
    "Fri",
    "Sat"
  ];
  const monthNames = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec"
  ];

  return `${weekdayNames[speakerDate.getUTCDay()]}, ${monthNames[month - 1]} ${day}`;
}

function getUpcomingSpeakers(limit = 5) {
  const todayKey = getLocalDateKey();
  const entries = Array.isArray(speakerSchedule.speakers)
    ? speakerSchedule.speakers
    : [];

  return entries
    .filter(entry => entry.date >= todayKey)
    .slice(0, limit);
}

function getSpeakersResponse() {
  const upcomingSpeakers = getUpcomingSpeakers();

  if (upcomingSpeakers.length === 0) {
    return `Green Bay AA upcoming speakers: No upcoming speakers are scheduled right now. For more information visit ${SPEAKERS_URL}`;
  }

  const lines = upcomingSpeakers.map(
    entry => `${formatSpeakerDate(entry.date)}: ${entry.speaker}`
  );

  return [
    "Green Bay AA upcoming speakers:",
    ...lines,
    "Reply STOP to opt out or HELP for help."
  ].join("\n");
}

function getWeekEntryForDate(date) {
  const weekdayKey = ["sunday", "monday", "tuesday", "wednesday",
    "thursday", "friday", "saturday"][date.getUTCDay()];

  const daySchedule = schedule.days.find(
    day => day.key === weekdayKey
  );

  if (
    !daySchedule ||
    !Array.isArray(daySchedule.callers) ||
    daySchedule.callers.length === 0
  ) {
    return null;
  }

  const weekIndex = Math.floor(
    (date.getUTCDate() - 1) / 7
  );

  const weekEntry =
    daySchedule.callers[weekIndex] ||
    daySchedule.callers[
      daySchedule.callers.length - 1
    ];

  return weekEntry;
}

function getVolunteerForDate(date) {
  return resolveShiftVolunteer(getWeekEntryForDate(date), date);
}

/*
 * A week entry is either a single all-day caller, or a "shifts" array
 * that splits that day's on-call window into smaller time blocks.
 */
function resolveShiftVolunteer(weekEntry, date) {
  if (!weekEntry) {
    return null;
  }

  if (
    !Array.isArray(weekEntry.shifts) ||
    weekEntry.shifts.length === 0
  ) {
    return weekEntry;
  }

  const activeShift = weekEntry.shifts.find(
    shift => isWithinShift(date, shift)
  );

  return activeShift || weekEntry.shifts[0];
}

function isWithinShift(date, shift) {
  const currentMinutes =
    date.getUTCHours() * 60 + date.getUTCMinutes();
  const startMinutes = parseTimeToMinutes(shift.start);
  const endMinutes = parseTimeToMinutes(shift.end);

  if (startMinutes === endMinutes) {
    return true;
  }

  if (startMinutes < endMinutes) {
    return (
      currentMinutes >= startMinutes &&
      currentMinutes < endMinutes
    );
  }

  // Shift wraps past midnight (e.g. 17:00 to 05:00)
  return (
    currentMinutes >= startMinutes ||
    currentMinutes < endMinutes
  );
}

function parseTimeToMinutes(timeString) {
  const [hours, minutes] = timeString
    .split(":")
    .map(Number);

  return hours * 60 + minutes;
}

function getCurrentAndNextVolunteer(instant = new Date()) {
  // Use a single clock snapshot across both lookups.
  const now = getLocalNow(instant);
  const currentShiftDate = getCurrentShiftDate(now);
  const nextShiftDate = getNextShiftDate(now);

  return {
    current: getVolunteerForDate(
      currentShiftDate
    ),
    next: getVolunteerForDate(
      nextShiftDate
    )
  };
}

async function updateForwardFromSchedule(env) {
  const { current } =
    getCurrentAndNextVolunteer();

  const phone = normalizePhoneNumber(
    current?.phone ||
    env.DEFAULT_FORWARD_NUMBER ||
    ""
  );

  if (!isValidNorthAmericanPhone(phone)) {
    throw new Error(
      "No valid scheduled or default forwarding number was found."
    );
  }

  await env.HOTLINE_KV.put(
    FORWARD_KEY,
    SCHEDULE_MODE
  );

  console.log(
    `Scheduled hotline forwarding updated to ${phone}`
  );
}

/* =========================================================
   FORWARDING HELPERS
   ========================================================= */

async function getForwardNumber(env) {
  const storedNumber =
    await env.HOTLINE_KV.get(FORWARD_KEY);

  const forwardNumber = normalizePhoneNumber(
    storedNumber === SCHEDULE_MODE
      ? (getCurrentAndNextVolunteer().current?.phone || env.DEFAULT_FORWARD_NUMBER || "")
      : (storedNumber || env.DEFAULT_FORWARD_NUMBER || "")
  );

  if (!isValidNorthAmericanPhone(forwardNumber)) {
    throw new Error(
      "A valid hotline forwarding number is not configured."
    );
  }

  return forwardNumber;
}

function isValidNorthAmericanPhone(phone) {
  return /^\+1\d{10}$/.test(phone);
}

function directForwardXml(forwardNumber) {
  const safeForwardNumber =
    escapeXml(forwardNumber);

  return `
    <Dial
      callerId="${escapeXml(TWILIO_NUMBER)}"
      answerOnBridge="true"
      timeout="25"
    >
      <Number>${safeForwardNumber}</Number>
    </Dial>
  `;
}

function publicHotlineXml(forwardNumber) {
  return `
    <Play>${escapeXml(GREETING_AUDIO_URL)}</Play>
    <Pause length="1"/>
    ${directForwardXml(forwardNumber)}
  `;
}

// Keep the admin menu separate: only the greeting can be skipped.
function adminGreetingXml(forwardNumber) {
  return `
    <Gather input="dtmf" numDigits="1" finishOnKey=""
      action="/skip-greeting" method="POST" timeout="1">
      <Play>${escapeXml(GREETING_AUDIO_URL)}</Play>
    </Gather>
    ${directForwardXml(forwardNumber)}
  `;
}

async function handleGreetingInput({ isAdmin, digits, env }) {
  const forwardNumber = await getForwardNumber(env);
  return twimlResponse(
    isAdmin && digits === "1"
      ? directForwardXml(forwardNumber)
      : publicHotlineXml(forwardNumber)
  );
}

/* =========================================================
   INITIAL VOICE HANDLER
   ========================================================= */

async function handleInitial({
  isAdmin,
  env
}) {
  const forwardNumber =
    await getForwardNumber(env);

  if (!isAdmin) {
    return twimlResponse(
      publicHotlineXml(forwardNumber)
    );
  }

  return twimlResponse(`
    <Gather
      input="dtmf"
      numDigits="1"
      action="/menu"
      method="POST"
      timeout="8"
    >
      <Say voice="Polly.Joanna">
        You have reached the Green Bay area
        Alcoholics Anonymous hotline administrator options.

        Press 1 to forward this call to the
        currently scheduled volunteer.

        Press 2 to hear who is currently on call
        and who will be next at the next shift start.

        Press 3 to restore forwarding to the currently scheduled volunteer.

        Press 9 to temporarily change the number
        that hotline calls are forwarded to.
      </Say>
    </Gather>

    ${adminGreetingXml(forwardNumber)}
  `);
}

/* =========================================================
   ADMIN MENU
   ========================================================= */

async function handleMenu({
  isAdmin,
  digits,
  env
}) {
  const forwardNumber =
    await getForwardNumber(env);

  if (!isAdmin) {
    return twimlResponse(
      publicHotlineXml(forwardNumber)
    );
  }

  if (digits === "1") {
    return twimlResponse(
      adminGreetingXml(forwardNumber)
    );
  }

  if (digits === "2") {
    const { current, next } =
      getCurrentAndNextVolunteer();

    const currentName =
      current?.name ||
      "No volunteer is currently scheduled";

    const nextName =
      next?.name ||
      "No volunteer is scheduled for the next shift";

    return twimlResponse(`
      <Say voice="Polly.Joanna">
        The current volunteer on call is
        ${escapeXml(currentName)}.

        The next volunteer at the next shift start
        will be ${escapeXml(nextName)}.
      </Say>

      <Pause length="1"/>

      <Redirect method="POST">
        /menu
      </Redirect>
    `);
  }

  if (digits === "3") {
    const { current } = getCurrentAndNextVolunteer();
    const scheduledPhone = normalizePhoneNumber(current?.phone || "");

    if (!isValidNorthAmericanPhone(scheduledPhone)) {
      return twimlResponse(
        '<Say voice="Polly.Joanna">No valid volunteer is currently scheduled. The forwarding number has not changed.</Say>' +
        adminGreetingXml(forwardNumber)
      );
    }

    // Clear the temporary override without creating a new shift or changing
    // its original end time. Resolve the normal roster on every future call.
    await env.HOTLINE_KV.put(FORWARD_KEY, SCHEDULE_MODE);

    return twimlResponse(
      '<Say voice="Polly.Joanna">Forwarding has been restored to the currently scheduled volunteer. Their regular shift will end at its usual time.</Say>' +
      adminGreetingXml(scheduledPhone)
    );
  }

  if (digits === "9") {
    return twimlResponse(`
      <Gather
        input="dtmf"
        finishOnKey="#"
        action="/admin-set-number"
        method="POST"
        timeout="15"
      >
        <Say voice="Polly.Joanna">
          Please enter the ten digit phone number,
          including area code, that you would like
          hotline calls forwarded to.

          When finished, press the pound key.
        </Say>
      </Gather>

      <Say voice="Polly.Joanna">
        No number was entered. Keeping the existing
        forwarding number.
      </Say>

      ${adminGreetingXml(forwardNumber)}
    `);
  }

  return twimlResponse(
    adminGreetingXml(forwardNumber)
  );
}

/* =========================================================
   ADMIN NUMBER CHANGE
   ========================================================= */

async function handleAdminSetNumber({
  isAdmin,
  digits,
  env
}) {
  const existingForwardNumber =
    await getForwardNumber(env);

  if (!isAdmin) {
    return twimlResponse(
      publicHotlineXml(
        existingForwardNumber
      )
    );
  }

  const newNumber =
    normalizePhoneNumber(digits);

  if (!isValidNorthAmericanPhone(newNumber)) {
    return twimlResponse(`
      <Say voice="Polly.Joanna">
        The number you entered was not recognized
        as a valid ten digit North American phone number.

        The existing forwarding number will remain active.
      </Say>

      ${adminGreetingXml(
        existingForwardNumber
      )}
    `);
  }

  await env.HOTLINE_KV.put(
    FORWARD_KEY,
    newNumber
  );

  return twimlResponse(`
    <Say voice="Polly.Joanna">
      Thank you. The hotline will now be forwarded
      to the new number.

      Forwarding this call now.
    </Say>

    <Pause length="1"/>

    <Dial
      callerId="${escapeXml(TWILIO_NUMBER)}"
      answerOnBridge="true"
      timeout="25"
    >
      <Number>${escapeXml(newNumber)}</Number>
    </Dial>
  `);
}

/* =========================================================
   SMS HANDLER
   ========================================================= */

async function handleSms({
  from,
  messageBody,
  optOutType,
  env
}) {
  const keyword =
    normalizeSmsKeyword(messageBody);

  /*
   * Advanced Opt-Out has already processed and replied
   * to STOP, START, or HELP when OptOutType is included.
   */
  if (optOutType === "STOP") {
    await saveSmsConsent(env, from, {
      status: "opted_out",
      keyword
    });

    return smsResponse();
  }

  if (optOutType === "HELP") {
    return smsResponse();
  }

  /*
   * If MEETINGS, EVENTS, or SPEAKERS is configured as an
   * Advanced Opt-Out opt-in keyword, Twilio may identify
   * it as START and send the confirmation automatically.
   * We still send the requested resource response.
   */
  if (
    optOutType === "START" &&
    SMS_KEYWORDS.includes(keyword)
  ) {
    await saveSmsConsent(env, from, {
      status: "opted_in",
      keyword
    });

    return smsResponse(
      getKeywordResponse(keyword)
    );
  }

  if (optOutType === "START") {
    await saveSmsConsent(env, from, {
      status: "opted_in",
      keyword
    });

    return smsResponse();
  }

  if (SMS_KEYWORDS.includes(keyword)) {
    await saveSmsConsent(env, from, {
      status: "opted_in",
      keyword
    });

    return smsResponse(
      getOptInConfirmation(),
      getKeywordResponse(keyword)
    );
  }

  /*
   * Fallback handling when Advanced Opt-Out is not enabled.
   * Twilio normally handles standard STOP filtering before
   * the application sends additional messages.
   */
  if (OPT_OUT_KEYWORDS.includes(keyword)) {
    await saveSmsConsent(env, from, {
      status: "opted_out",
      keyword
    });

    return smsResponse(
      "Green Bay AA / AA District 01: You have been opted out and will receive no further messages. Reply START to opt back in."
    );
  }

  if (OPT_IN_KEYWORDS.includes(keyword)) {
    await saveSmsConsent(env, from, {
      status: "opted_in",
      keyword
    });

    return smsResponse(
      "Green Bay AA / AA District 01: You have been opted in. Reply MEETINGS, EVENTS, or SPEAKERS for information. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help."
    );
  }

  if (keyword === "HELP") {
    return smsResponse(
      `Green Bay AA / AA District 01: For assistance, call 920-432-2600 or visit ${TEXT_INFO_URL} Reply STOP to opt out. This is not an emergency service. Call 911 or 988 in an emergency.`
    );
  }

  return smsResponse(
    "Green Bay AA / AA District 01: Keyword not recognized. Reply MEETINGS for local meeting information, EVENTS for upcoming events, or SPEAKERS for speaker information. Reply STOP to opt out or HELP for help."
  );
}

function normalizeSmsKeyword(messageBody) {
  return String(messageBody)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function getOptInConfirmation() {
  return "Green Bay AA / AA District 01: You are opted in to receive automated SMS messages related to your request. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help.";
}

function getKeywordResponse(keyword) {
  switch (keyword) {
    case "MEETINGS":
      return `Green Bay AA meeting information: View local AA meeting locations and schedules at ${MEETINGS_URL} Reply STOP to opt out or HELP for help.`;

    case "EVENTS":
      return `Green Bay AA event information: View upcoming AA District 01 events at ${EVENTS_URL} Reply STOP to opt out or HELP for help.`;

    case "SPEAKERS":
      return getSpeakersResponse();

    default:
      return "";
  }
}

/* =========================================================
   SMS CONSENT RECORDS
   ========================================================= */

async function saveSmsConsent(
  env,
  phone,
  {
    status,
    keyword
  }
) {
  if (
    !env.HOTLINE_KV ||
    !phone
  ) {
    return;
  }

  const consentKey =
    `sms_consent:${phone}`;

  const consentRecord = {
    status,
    keyword,
    source: "inbound_sms_keyword",
    updatedAt: new Date().toISOString()
  };

  await env.HOTLINE_KV.put(
    consentKey,
    JSON.stringify(consentRecord)
  );
}

/* =========================================================
   RESPONSE UTILITIES
   ========================================================= */

function twimlResponse(bodyXml) {
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Response>${bodyXml}</Response>`;

  return new Response(xml, {
    status: 200,
    headers: {
      "Content-Type":
        "text/xml; charset=UTF-8",
      "Cache-Control":
        "no-store"
    }
  });
}

function smsResponse(...messages) {
  const messageXml = messages
    .filter(Boolean)
    .map(
      message =>
        `<Message>${escapeXml(message)}</Message>`
    )
    .join("");

  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Response>${messageXml}</Response>`;

  return new Response(xml, {
    status: 200,
    headers: {
      "Content-Type":
        "text/xml; charset=UTF-8",
      "Cache-Control":
        "no-store"
    }
  });
}

function jsonResponse(data) {
  return new Response(
    JSON.stringify(data),
    {
      status: 200,
      headers: {
        "Content-Type":
          "application/json; charset=UTF-8",
        "Cache-Control":
          "no-store"
      }
    }
  );
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}