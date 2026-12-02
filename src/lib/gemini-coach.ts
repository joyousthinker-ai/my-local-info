// Gemini API를 활용한 영어 문법 교정 및 맞춤 피드백 엔진
//
// ✅ 작동 확인된 모델 (2026-11 기준):
//   gemini-2.5-flash  — 빠르고 안정적, 이미지 지원
//   gemini-3.8-flash  — 최신 (구글 권장)
//   gemini-3.5-flash  — 추론 기능 포함
// ❌ 서비스 종료된 모델:
//   gemini-2.0-flash, gemini-1.5-flash → 404 NOT_FOUND

const MODELS = ['gemini-2.5-flash', 'gemini-3.8-flash', 'gemini-3.5-flash'];

// ── 공통 타입 ───────────────────────────────────────────────

export interface MistakeDetail {
  original: string;   // 틀린 원문
  corrected: string;  // 올바른 교정
  reason: string;     // 이유 설명 (한국어)
}

export interface CoachResult {
  extractedText: string;
  correctedText: string;
  summaryFeedback: string;
  mistakes: MistakeDetail[];
  casualAlternative: string;
  formalAlternative: string;
  studyTips: string[];
  score: number;
}

export interface TranslateResult {
  detectedLanguage: 'korean' | 'english' | 'other';
  translatedText: string;
  alternativeTranslations: string[];
  nuanceNote: string;
}

// ── 공통 헬퍼: Gemini API 호출 ──────────────────────────────

async function callGemini(
  apiKey: string,
  systemInstruction: string,
  contents: any[],
  temperature = 0.3
): Promise<string> {
  let lastError: any = null;

  for (const model of MODELS) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents,
            systemInstruction: { parts: [{ text: systemInstruction }] },
            generationConfig: {
              responseMimeType: 'application/json',
              temperature,
            },
          }),
        }
      );

      if (!res.ok) {
        const errBody = await res.text();
        console.warn(`[Gemini ${model}] HTTP ${res.status}:`, errBody.substring(0, 150));
        lastError = new Error(`API 오류 (${res.status})`);
        continue;
      }

      const data = await res.json();

      if (data.error) {
        console.warn(`[Gemini ${model}] API error:`, data.error.message);
        lastError = new Error(data.error.message);
        continue;
      }

      const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) {
        lastError = new Error('AI 응답이 비어있습니다.');
        continue;
      }

      // 마크다운 코드블록 혹시 있으면 제거
      return rawText
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

    } catch (err: any) {
      console.warn(`[Gemini ${model}] 예외:`, err.message);
      lastError = err;
    }
  }

  throw lastError || new Error('AI 서버에 연결할 수 없습니다. 잠시 후 다시 시도해주세요.');
}

// ── 공통 헬퍼: API 키 가져오기 ─────────────────────────────

function getApiKey(customKey?: string): string {
  const key =
    customKey ||
    process.env.NEXT_PUBLIC_GEMINI_API_KEY ||
    process.env.GEMINI_API_KEY ||
    '';
  if (!key) throw new Error('Gemini API 키가 설정되지 않았습니다.');
  return key;
}

// ── 공통 헬퍼: mistakes 필드 정규화 ────────────────────────
// AI가 필드명을 correction/explanation 등으로 다르게 반환하는 경우 대응

function normalizeMistakes(raw: any[]): MistakeDetail[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((m: any) => ({
    // AI가 corrected / correction / fixed / suggestion 중 아무거나 쓸 수 있음
    original:  m.original  || m.wrong    || m.error   || '',
    corrected: m.corrected || m.correction || m.fixed  || m.suggestion || '',
    // AI가 reason / explanation / description 중 아무거나 쓸 수 있음
    reason:    m.reason    || m.explanation || m.description || m.note || '',
  })).filter((m) => m.original || m.corrected); // 빈 항목 제거
}

// ── 1. 영어 문법 교정 분석 ──────────────────────────────────
//
// 프롬프트에 실제 JSON 예시를 넣어서 AI가 필드명을 정확히 따르도록 강제

const COACH_SYSTEM_PROMPT = `
당신은 한국인 영어 초보자를 위한 수석 영어 코치입니다.
사용자의 영어 텍스트(또는 이미지)를 분석해서 아래 형식의 JSON 하나만 반환하세요.
마크다운(\`\`\`json)이나 설명 문구는 절대 추가하지 마세요. 오직 JSON 텍스트만 출력하세요.

반환할 JSON 형식 (키 이름을 반드시 이대로 사용):
{
  "extractedText": "원문 그대로 (오타 포함)",
  "correctedText": "원어민처럼 자연스럽게 교정된 문장",
  "summaryFeedback": "따뜻하고 격려하는 전체 총평 (한국어 1~2문장)",
  "mistakes": [
    {
      "original": "틀린 단어나 구절",
      "corrected": "올바른 단어나 구절",
      "reason": "왜 틀렸는지 쉽게 설명 (한국어)"
    }
  ],
  "casualAlternative": "친구나 카톡에서 쓸 수 있는 편한 영어 표현",
  "formalAlternative": "직장 이메일이나 격식 있는 상황에서 쓸 영어 표현",
  "studyTips": ["학습 팁 1 (한국어)", "학습 팁 2 (한국어)"],
  "score": 85
}
`.trim();

export async function analyzeEnglish({
  text,
  imageBase64,
  mimeType = 'image/jpeg',
  apiKey,
}: {
  text?: string;
  imageBase64?: string;
  mimeType?: string;
  apiKey?: string;
}): Promise<CoachResult> {
  const key = getApiKey(apiKey);

  const parts: any[] = [];
  if (imageBase64) {
    parts.push({
      inline_data: {
        mime_type: mimeType,
        data: imageBase64.replace(/^data:image\/\w+;base64,/, ''),
      },
    });
    parts.push({
      text: `이 이미지 속 영어 문장을 읽고 위 JSON 형식으로 분석해주세요.${
        text ? `\n추가 전달: ${text}` : ''
      }`,
    });
  } else if (text) {
    parts.push({
      text: `다음 영어 문장을 위 JSON 형식으로 분석해주세요:\n"""\n${text}\n"""`,
    });
  } else {
    throw new Error('분석할 텍스트나 이미지를 입력해주세요.');
  }

  const rawJson = await callGemini(key, COACH_SYSTEM_PROMPT, [{ parts }]);

  let parsed: any;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    // JSON 파싱 실패 시 한 번 더 정리 시도
    try {
      const match = rawJson.match(/\{[\s\S]*\}/);
      parsed = match ? JSON.parse(match[0]) : null;
    } catch {
      parsed = null;
    }
    if (!parsed) throw new Error('AI 응답 형식 오류입니다. 다시 시도해주세요.');
  }

  // 필드명 불일치 대응 + 기본값 보완
  const result: CoachResult = {
    extractedText:      parsed.extractedText      || text || '',
    correctedText:      parsed.correctedText      || text || '',
    summaryFeedback:    parsed.summaryFeedback    || parsed.feedback || '',
    mistakes:           normalizeMistakes(parsed.mistakes || parsed.errors || []),
    casualAlternative:  parsed.casualAlternative  || parsed.casual  || parsed.correctedText || '',
    formalAlternative:  parsed.formalAlternative  || parsed.formal  || parsed.correctedText || '',
    studyTips:          Array.isArray(parsed.studyTips) ? parsed.studyTips : [],
    score:              typeof parsed.score === 'number' ? parsed.score : 0,
  };

  return result;
}

// ── 2. 한↔영 자동 번역 ────────────────────────────────────

const TRANSLATE_SYSTEM_PROMPT = `
당신은 한국어↔영어 전문 번역가입니다.
입력 텍스트의 언어를 자동 감지하고 반대 언어로 번역하세요.
마크다운(\`\`\`json)이나 설명 문구 없이 오직 JSON 텍스트만 반환하세요.

반환할 JSON 형식 (키 이름을 반드시 이대로 사용):
{
  "detectedLanguage": "korean",
  "translatedText": "번역된 메인 결과",
  "alternativeTranslations": ["다른 번역 표현 1", "다른 번역 표현 2"],
  "nuanceNote": "번역 시 주의한 뉘앙스 (없으면 빈 문자열)"
}

규칙:
- detectedLanguage 값: 한국어면 "korean", 영어면 "english", 그 외면 "other"
- 한국어 → 원어민이 실제로 쓰는 자연스러운 영어로 번역
- 영어 → 한국인이 일상에서 자연스럽게 쓰는 한국어로 번역
`.trim();

export async function translateText({
  text,
  apiKey,
}: {
  text: string;
  apiKey?: string;
}): Promise<TranslateResult> {
  if (!text.trim()) throw new Error('번역할 텍스트를 입력해주세요.');

  const key = getApiKey(apiKey);
  const contents = [
    { parts: [{ text: `다음 텍스트를 번역해주세요:\n"""\n${text}\n"""` }] },
  ];

  const rawJson = await callGemini(key, TRANSLATE_SYSTEM_PROMPT, contents, 0.2);

  let parsed: any;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    try {
      const match = rawJson.match(/\{[\s\S]*\}/);
      parsed = match ? JSON.parse(match[0]) : null;
    } catch {
      parsed = null;
    }
    if (!parsed) throw new Error('번역 응답 형식 오류입니다. 다시 시도해주세요.');
  }

  const result: TranslateResult = {
    detectedLanguage:         parsed.detectedLanguage || 'other',
    translatedText:           parsed.translatedText   || '',
    alternativeTranslations:  Array.isArray(parsed.alternativeTranslations)
                                ? parsed.alternativeTranslations : [],
    nuanceNote:               parsed.nuanceNote || '',
  };

  return result;
}
