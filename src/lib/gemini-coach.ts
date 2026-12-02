// Gemini API를 활용한 영어 문법 교정 및 맞춤 피드백 엔진
//
// ✅ 2026-12 기준 실측 속도/안정성 최적화 순서:
//   1. gemini-3.5-flash-lite — ~1.3초 초고속, 안정적, JSON/한국어/이미지 지원
//   2. gemini-2.5-flash      — thinkingBudget: 0 적용 시 ~1.3초, 고품질 폴백
//   3. gemini-3.8-flash      — 최신 모델 (비상용 폴백)

interface ModelConfig {
  name: string;
  disableThinking?: boolean;
}

const MODELS: ModelConfig[] = [
  { name: 'gemini-3.5-flash-lite' },
  { name: 'gemini-2.5-flash', disableThinking: true },
  { name: 'gemini-3.8-flash' },
];

const REQUEST_TIMEOUT_MS = 25000; // 25초 이상 지연 시 다음 모델로 자동 전환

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

// ── 공통 헬퍼: 친절한 에러 메시지 변환 ───────────────────────

function formatApiError(status: number, rawMessage: string): string {
  if (status === 400) return '요청 형식이나 API 키가 올바르지 않습니다. 잠시 후 다시 시도해주세요.';
  if (status === 401 || status === 403) return 'API 키 권한 문제가 발생했습니다. 관리자에게 API 키 설정을 문의해주세요.';
  if (status === 429) return '잠시 요청이 너무 많습니다. 10초 뒤 다시 시도해주세요.';
  if (status >= 500) return '구글 AI 서버가 일시적으로 혼잡합니다. 잠시 후 다시 시도해주세요.';
  return `AI 연결 오류 (${status}): ${rawMessage.substring(0, 80)}`;
}

// ── 공통 헬퍼: Gemini API 호출 (타임아웃 + 자동 폴백) ─────────

async function callGemini(
  apiKey: string,
  systemInstruction: string,
  contents: any[],
  temperature = 0.3
): Promise<string> {
  let lastError: Error | null = null;

  for (const model of MODELS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const generationConfig: Record<string, any> = {
        responseMimeType: 'application/json',
        temperature,
      };
      // 2.5-flash는 thinkingBudget: 0 설정 시 추론 대기를 생략해 ~1.3초로 빨라짐
      if (model.disableThinking) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model.name}:generateContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            contents,
            systemInstruction: { parts: [{ text: systemInstruction }] },
            generationConfig,
          }),
        }
      );

      if (!res.ok) {
        const errBody = await res.text();
        let errMsg = errBody;
        try {
          const parsedErr = JSON.parse(errBody);
          errMsg = parsedErr?.error?.message || errBody;
        } catch {
          // 텍스트 그대로 사용
        }
        console.warn(`[Gemini ${model.name}] HTTP ${res.status}:`, errMsg.substring(0, 150));
        lastError = new Error(formatApiError(res.status, errMsg));
        // 401/403 API 키 자체 오류면 다른 모델도 동일하게 실패하므로 바로 중단
        if (res.status === 401 || res.status === 403) {
          throw lastError;
        }
        continue;
      }

      const data = await res.json();

      if (data.error) {
        console.warn(`[Gemini ${model.name}] API error:`, data.error.message);
        lastError = new Error(formatApiError(data.error.code || 500, data.error.message));
        continue;
      }

      const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) {
        lastError = new Error('AI 응답이 비어있습니다. 다시 시도해주세요.');
        continue;
      }

      return rawText
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        console.warn(`[Gemini ${model.name}] 시간 초과 (${REQUEST_TIMEOUT_MS / 1000}초)`);
        lastError = new Error('AI 응답 시간이 초과되었습니다. 잠시 후 다시 시도해주세요.');
      } else {
        console.warn(`[Gemini ${model.name}] 예외:`, err?.message);
        lastError = err instanceof Error ? err : new Error('네트워크 오류가 발생했습니다.');
        // 키 권한 오류는 즉시 전달
        if (lastError.message.includes('API 키 권한')) {
          throw lastError;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new Error('AI 서버에 연결할 수 없습니다. 잠시 후 다시 시도해주세요.');
}

// ── 공통 헬퍼: API 키 가져오기 ─────────────────────────────

function getApiKey(customKey?: string): string {
  const key = (
    customKey ||
    process.env.NEXT_PUBLIC_GEMINI_API_KEY ||
    process.env.GEMINI_API_KEY ||
    ''
  ).trim();
  if (!key) {
    throw new Error('Gemini API 키가 설정되지 않았습니다. 환경변수(NEXT_PUBLIC_GEMINI_API_KEY)를 확인해주세요.');
  }
  return key;
}

// ── 공통 헬퍼: JSON 안전 파싱 ──────────────────────────────

function parseJsonSafely(rawJson: string, fallbackErrorMessage: string): any {
  try {
    return JSON.parse(rawJson);
  } catch {
    try {
      const match = rawJson.match(/\{[\s\S]*\}/);
      if (match) return JSON.parse(match[0]);
    } catch {
      // 무시하고 에러 반환
    }
    throw new Error(fallbackErrorMessage);
  }
}

// ── 공통 헬퍼: mistakes 필드 정규화 ────────────────────────

function normalizeMistakes(raw: any[]): MistakeDetail[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((m: any) => ({
      original: m?.original || m?.wrong || m?.error || '',
      corrected: m?.corrected || m?.correction || m?.fixed || m?.suggestion || '',
      reason: m?.reason || m?.explanation || m?.description || m?.note || '',
    }))
    .filter((m) => m.original || m.corrected);
}

// ── 1. 영어 문법 교정 분석 ──────────────────────────────────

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
        data: imageBase64.replace(/^data:[^;]+;base64,/, ''),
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
  const parsed = parseJsonSafely(rawJson, 'AI 응답 형식 오류입니다. 다시 시도해주세요.');

  return {
    extractedText: parsed.extractedText || text || '',
    correctedText: parsed.correctedText || text || '',
    summaryFeedback: parsed.summaryFeedback || parsed.feedback || '',
    mistakes: normalizeMistakes(parsed.mistakes || parsed.errors || []),
    casualAlternative: parsed.casualAlternative || parsed.casual || parsed.correctedText || '',
    formalAlternative: parsed.formalAlternative || parsed.formal || parsed.correctedText || '',
    studyTips: Array.isArray(parsed.studyTips) ? parsed.studyTips : [],
    score: typeof parsed.score === 'number' ? parsed.score : 0,
  };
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
  const parsed = parseJsonSafely(rawJson, '번역 응답 형식 오류입니다. 다시 시도해주세요.');

  return {
    detectedLanguage: parsed.detectedLanguage || 'other',
    translatedText: parsed.translatedText || '',
    alternativeTranslations: Array.isArray(parsed.alternativeTranslations)
      ? parsed.alternativeTranslations
      : [],
    nuanceNote: parsed.nuanceNote || '',
  };
}
