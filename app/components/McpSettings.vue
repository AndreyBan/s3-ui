<script setup lang="ts">
import type { McpSettingsInput, McpStatus, S3ProfileMeta } from '../../shared/types'

defineProps<{ profiles: S3ProfileMeta[] }>()

const toast = useToast()
const { confirm } = useConfirm()
const status = ref<McpStatus>()
const draft = reactive<McpSettingsInput>({ enabled: false, profileIds: [], uploadRoots: [] })
const busy = ref(false)

function applyStatus(value: McpStatus) {
  status.value = value
  draft.enabled = value.enabled
  draft.profileIds = value.profileIds
  draft.uploadRoots = value.uploadRoots
}

async function run(action: () => Promise<void>) {
  busy.value = true
  try {
    await action()
  } catch (error) {
    toast.error(error instanceof Error ? error.message : 'Не удалось изменить настройки MCP.')
  } finally {
    busy.value = false
  }
}

onMounted(() => run(async () => applyStatus(await unwrap(api().getMcpStatus()))))

async function addFolders() {
  await run(async () => {
    const paths = await unwrap(api().pickMcpUploadFolders())
    draft.uploadRoots = [...new Set([...draft.uploadRoots, ...paths])]
  })
}

async function save() {
  await run(async () => {
    applyStatus(await unwrap(api().saveMcpSettings({
      enabled: draft.enabled,
      profileIds: [...draft.profileIds],
      uploadRoots: [...draft.uploadRoots],
    })))
    if (!status.value?.error) toast.success('Настройки MCP сохранены')
  })
}

async function copyConfig() {
  await run(async () => {
    await unwrap(api().copyMcpConfig())
    toast.success('Конфигурация Codex скопирована')
  })
}

async function rotateToken() {
  if (!await confirm({
    title: 'Обновить токен MCP?',
    message: 'Скопируйте новую конфигурацию и замените её в Codex. Старый токен сразу перестанет действовать.',
    confirmLabel: 'Обновить токен',
  })) return

  await run(async () => {
    await unwrap(api().rotateMcpToken())
    toast.success('Токен MCP обновлён')
  })
}
</script>

<template>
  <section class="card space-y-4 p-4" aria-labelledby="mcp-title">
    <div class="flex flex-wrap items-baseline justify-between gap-2">
      <h2 id="mcp-title" class="text-lg font-semibold">MCP</h2>
      <p v-if="status" class="text-sm text-slate-500 dark:text-slate-400" role="status">
        {{ status.running ? status.url : 'Сервер остановлен' }}
      </p>
    </div>

    <p v-if="status?.error" class="text-sm text-rose-600 dark:text-rose-400" role="alert">
      {{ status.error }}
    </p>

    <form v-if="status" class="space-y-4" @submit.prevent="save">
      <fieldset :disabled="busy" class="space-y-4">
        <label class="flex items-center gap-2 text-sm font-medium">
          <input v-model="draft.enabled" type="checkbox" class="h-4 w-4" />
          Включить локальный MCP-сервер
        </label>

        <fieldset class="space-y-1">
          <legend class="mb-1 text-sm font-medium">Доступные профили</legend>
          <p v-if="!profiles.length" class="text-sm text-slate-500">Добавьте профиль подключения.</p>
          <label v-for="profile in profiles" :key="profile.id" class="flex items-center gap-2 text-sm">
            <input v-model="draft.profileIds" :value="profile.id" type="checkbox" class="h-4 w-4" />
            <span>{{ profile.name }}</span>
            <span class="text-slate-500 dark:text-slate-400">{{ profile.bucket }}</span>
          </label>
        </fieldset>

        <fieldset class="space-y-1">
          <legend class="mb-1 text-sm font-medium">Папки для загрузки</legend>
          <p v-if="!draft.uploadRoots.length" class="text-sm text-slate-500">
            Выберите папки, из которых Codex сможет загружать файлы.
          </p>
          <ul v-else class="space-y-1 text-sm">
            <li v-for="path in draft.uploadRoots" :key="path" class="flex items-center justify-between gap-2">
              <code class="min-w-0 break-all">{{ path }}</code>
              <button
                type="button"
                class="btn-ghost"
                :aria-label="`Убрать папку ${path}`"
                @click="draft.uploadRoots = draft.uploadRoots.filter(root => root !== path)"
              >Убрать</button>
            </li>
          </ul>
          <button type="button" class="btn-ghost" @click="addFolders">Добавить папки</button>
        </fieldset>

        <div class="flex flex-wrap gap-2">
          <button type="submit" class="btn-primary">Сохранить настройки MCP</button>
          <button type="button" class="btn-ghost" @click="copyConfig">Скопировать конфигурацию Codex</button>
          <button type="button" class="btn-ghost" @click="rotateToken">Обновить токен</button>
        </div>
      </fieldset>
    </form>
  </section>
</template>
