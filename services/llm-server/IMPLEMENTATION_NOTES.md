# Проверяемые границы интеграции

## Контекст

Адаптер предназначен для официального Ollama `phi4` Q4_K_M: architecture phi3,
context 16384, tokenizer gpt2 с pre-tokenizer dbrx. Проверяются manifest digest,
SHA-256 шаблона, отсутствие добавочного system prompt и метаданные tokenizer.
Другой digest/шаблон не считается автоматически совместимым.

Проверенный manifest SHA-256:
`ac896e5b8b34a1f4efa7b14d7520725140d5512484457fab45d2a4ea14c69dba`.
Template SHA-256:
`32695b892af87ef8fca6e13a1a31c67c1441d7398be037e366e2fc763857c06a`.
Manifest получен из официального registry без скачивания весов.

Для двух сообщений (system, user) фиксированный шаблон добавляет роли,
разделители и assistant prefix. Считаются UTF-8 bytes **всего** отрендеренного
ввода, schema JSON и два дополнительных токена. Это верхняя граница, не точное
число токенов. Byte-level BPE начинает с единиц исходных байтов, merges уменьшают
их число; DBRX splitting не добавляет содержимое. Специальные токены считаются
их длинными текстовыми написаниями, что дополнительно завышает оценку.
Резерв генерации входит в num_ctx. API отклоняет текст до загрузки модели,
если граница не помещается. Пользовательский текст и prompt не усекаются.

Ollama 0.13.5 поддерживает `truncate:false` и `shift:false`. Совместимый
httpx transport явно добавляет эти поля в запрос ChatOllama `/api/chat`,
поскольку Python SDK не всегда экспортирует их. Проверка запроса есть в тестах.
`done_reason` должен быть `stop`; `length` и отсутствие причины — ошибка.

Первичные источники:

- [Phi4 artifact metadata](https://ollama.com/library/phi4:latest/blobs/fd7b6731c33c)
- [Phi4 chat template](https://ollama.com/library/phi4:latest/blobs/32695b892af8)
- [Pinned Ollama tokenizer implementation](https://github.com/ollama/ollama/blob/v0.13.5/llama/llama.cpp/src/llama-vocab.cpp)
- [Pinned prompt/context handling](https://github.com/ollama/ollama/blob/v0.13.5/server/prompt.go)
- [Pinned HTTP handlers](https://github.com/ollama/ollama/blob/v0.13.5/server/routes.go)

## Отмена

Внешний HTTP не streaming. Внутренний ChatOllama использует асинхронный поток
и отдельный httpx transport для каждой цепочки. При отмене закрываются iterator
и весь принадлежащий цепочке transport. Генерация не исполняется в detached thread.
После закрытия соединения API отправляет `keep_alive:0` для настроенной модели
и всех runners выделенной Ollama, затем требует валидный пустой `/api/ps`.
Исходник закреплённой Ollama передаёт HTTP request context в scheduler/completion.
Неподтверждённая очистка сохраняет recovery-маркер.

При внезапной смерти самого API закрытие старого запроса нельзя подтвердить.
Загрузка/inference при старте поэтому требует ручного перезапуска Ollama
и явного авторизованного подтверждения, даже когда `/api/ps` пуст.

Проверки transport с искусственным HTTP-сервером доказывают закрытие соединения
и порядок вызовов клиента. Они не доказывают физическое освобождение VRAM:
это отдельная приёмка закреплённого Ollama/драйвера на GPU.
