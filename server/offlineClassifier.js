function classifyOfflineFromTranscript({
  transcript = "",
  speechDurationSec = 0,
  rms = null,
}) {
  const clean = String(transcript || "").trim();
  const lower = clean.toLowerCase();

  // 1. Pure silence or ringing/noise with no speech transcribed
  if (!clean || speechDurationSec < 0.35 || clean.split(/\s+/).length < 2) {
    const note =
      rms !== null && rms < 0.002
        ? "Silence detected (no audio captured)"
        : "Ringing or no clear speech detected";
    return {
      conversation_occurred: false,
      detected_status: "No Answer",
      summary: note,
      action_item: "",
      localOnly: true,
    };
  }

  // 2. Indian carrier / IVR phrase detection (Devanagari & Romanized Hindi/English)
  const rules = [
    {
      status: "Busy",
      pattern:
        /\b(vyast|busy|dusri call|another call|wait on the line|pratiksha)\b|व्यस्त|दूसरी कॉल/i,
      note: "Carrier message: number busy",
    },
    {
      status: "Switched Off",
      pattern:
        /\b(switched off|switch off|power off|band hai|mobile band)\b|स्विच ऑफ|बंद है/i,
      note: "Carrier message: phone switched off",
    },
    {
      status: "Not Reachable",
      pattern:
        /\b(sampark kshetra|kshetra se bahar|not reachable|out of coverage|coverage area|network se bahar|unreachable)\b|संपर्क क्षेत्र|पहुंच से बाहर/i,
      note: "Carrier message: out of coverage / not reachable",
    },
    {
      status: "Wrong Number",
      pattern:
        /\b(wrong number|galat number|amany|invalid number|does not exist|sahi number)\b|गलत नंबर|अमान्य/i,
      note: "Wrong or invalid number",
    },
    {
      status: "Voicemail",
      pattern:
        /\b(voicemail|voice mail|leave a message|after the beep|sandesh chhod|tone ke baad)\b|वॉयसमेल|संदेश छोड़/i,
      note: "Reached automated voicemail",
    },
    {
      status: "No Answer",
      pattern:
        /\b(uttar nahi|jawab nahi|not answering|no answer|kripaya baad mein prayas|try again later)\b|उत्तर नहीं|जवाब नहीं/i,
      note: "Call unanswered (carrier announcement)",
    },
  ];

  // Only treat as pure IVR if transcript is short/announcement-like (< 38 words)
  const wordCount = clean.split(/\s+/).length;
  if (wordCount <= 38) {
    for (const rule of rules) {
      if (rule.pattern.test(clean) || rule.pattern.test(lower)) {
        return {
          conversation_occurred: false,
          detected_status: rule.status,
          summary: rule.note,
          action_item: "",
          localOnly: false,
        };
      }
    }

    if (
      /\b(call back later|baad mein call|abhi meeting mein|abhi busy|call later)\b/i.test(
        lower
      ) &&
      wordCount <= 18
    ) {
      return {
        conversation_occurred: false,
        detected_status: "Call Back Later",
        summary: clean,
        action_item: "Call back later",
        localOnly: false,
      };
    }
  }

  // Fallback connected summary (when offline / all cloud quotas exhausted)
  const truncated = clean.length > 220 ? `${clean.slice(0, 217)}...` : clean;
  return {
    conversation_occurred: true,
    detected_status: "Connected",
    summary: truncated,
    action_item: "",
    localOnly: false,
  };
}

module.exports = {
  classifyOfflineFromTranscript,
};
