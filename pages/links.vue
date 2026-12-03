<script setup lang="ts">
import { ElMessage, ElMessageBox } from "element-plus";
import {
  shortlinkCreate,
  type Shortlink,
  type ShortlinkUpdate,
} from "~/shared/shortlinks";
import { formatDateTime } from "~/utils/format";

useHead({ title: "Links · DevConnect" });
const { capabilities, pending: accessPending, error: accessError } = usePortalAccess();
const shortlinkBase = useRuntimeConfig().public.shortlinksPublicUrl.replace(/\/+$/, "");
const pageSize = 25;
const page = ref(0);
const canRead = computed(() => capabilities.value.linksRead);
const { data, pending, error, refresh } = useAsyncData(
  "shortlinks",
  () => canRead.value
    ? $fetch<Shortlink[]>("/api/links", {
        query: { limit: pageSize + 1, offset: page.value * pageSize },
        retry: 0,
      })
    : Promise.resolve([]),
  { server: false, watch: [canRead, page], default: () => [] },
);
const signedOutOfManager = ref(false);
const disconnecting = ref(false);
const needsConnection = computed(() => {
  const code = (error.value?.data as { error?: string } | undefined)?.error;
  return signedOutOfManager.value || code === "shortlinks_connection_required" || code === "shortlinks_connection_expired";
});
const route = useRoute();
onMounted(() => {
  if (route.query.auth === "connected") ElMessage.success("Connected to shortlinks");
  else if (route.query.auth === "mismatch") ElMessage.error("Use the same account as the portal");
  else if (route.query.auth) ElMessage.error("Shortlinks sign-in was not completed");
});
const links = computed(() => data.value.slice(0, pageSize));
const hasNextPage = computed(() => data.value.length > pageSize);

const editorOpen = ref(false);
const editing = ref<Shortlink | null>(null);
const saving = ref(false);
const deleting = ref(false);
const formError = ref("");
const requestError = shallowRef<unknown>();
const form = reactive({
  code: "",
  url: "",
  ownerId: "",
  enabled: true,
  expiry: null as Date | null,
});

async function signOutOfManager() {
  if (disconnecting.value || saving.value || deleting.value) return;
  disconnecting.value = true;
  requestError.value = undefined;
  try {
    await $fetch("/api/shortlinks/connection", { method: "DELETE", retry: 0 });
    signedOutOfManager.value = true;
    editorOpen.value = false;
    editing.value = null;
    data.value = [];
    ElMessage.success("Signed out of bisz.me manager");
  } catch (cause) {
    requestError.value = cause;
  } finally {
    disconnecting.value = false;
  }
}

function shortUrl(code: string) {
  return `${shortlinkBase}/${code}`;
}

function openEditor(link: Shortlink | null = null) {
  editing.value = link;
  Object.assign(form, {
    code: link?.code ?? "",
    url: link?.url ?? "",
    ownerId: link?.owner_user_id == null ? "" : String(link.owner_user_id),
    enabled: link ? link.enabled === 1 : true,
    expiry: link?.expires_at ? new Date(link.expires_at) : null,
  });
  formError.value = "";
  editorOpen.value = true;
}

async function saveLink() {
  if (saving.value) return;
  const current = editing.value;
  const { code, url, ownerId, enabled, expiry } = form;
  const parsed = shortlinkCreate.safeParse({
    code: current ? undefined : code.trim() || undefined,
    url: url.trim(),
    owner_user_id: ownerId.trim() ? Number(ownerId.trim()) : null,
    enabled,
    expires_at: expiry?.toISOString() ?? null,
  });
  if (!parsed.success) {
    formError.value = parsed.error.issues[0]?.message ?? "Check the link fields.";
    return;
  }

  saving.value = true;
  formError.value = "";
  requestError.value = undefined;
  try {
    if (current) {
      const update: ShortlinkUpdate = {};
      if (parsed.data.url !== current.url) update.url = parsed.data.url;
      if (parsed.data.owner_user_id !== current.owner_user_id)
        update.owner_user_id = parsed.data.owner_user_id;
      if (enabled !== (current.enabled === 1)) update.enabled = enabled;
      const originalExpiry = current.expires_at ? new Date(current.expires_at).getTime() : null;
      if ((expiry?.getTime() ?? null) !== originalExpiry)
        update.expires_at = parsed.data.expires_at;
      if (Object.keys(update).length > 0) {
        await $fetch(`/api/links/${current.code}`, {
          method: "PATCH",
          body: update,
          retry: 0,
        });
        ElMessage.success("Link updated");
      }
    } else {
      await $fetch("/api/links", { method: "POST", body: parsed.data, retry: 0 });
      ElMessage.success("Link created");
    }
    editorOpen.value = false;
    if (!current && page.value !== 0) page.value = 0;
    else await refresh();
  } catch (cause) {
    formError.value = normalizeBackendError(cause).error_description;
  } finally {
    saving.value = false;
  }
}

async function deleteLink(link: Shortlink) {
  if (deleting.value) return;
  deleting.value = true;
  try {
    await ElMessageBox.confirm(
      `Delete "${link.code}" and its visit history?`,
      "Delete link",
      { type: "warning", confirmButtonText: "Delete" },
    );
    requestError.value = undefined;
    await $fetch(`/api/links/${link.code}`, { method: "DELETE", retry: 0 });
    ElMessage.success("Link deleted");
    if (links.value.length === 1 && page.value > 0) page.value--;
    else await refresh();
  } catch (cause) {
    if (cause !== "cancel" && cause !== "close") requestError.value = cause;
  } finally {
    deleting.value = false;
  }
}
</script>

<template>
  <section class="page" v-loading="accessPending">
    <PageHeader title="Links">
      <template #actions>
        <el-button
          v-if="canRead && !needsConnection"
          :loading="disconnecting"
          :disabled="pending || saving || deleting"
          @click="signOutOfManager"
        >Sign out of bisz.me manager</el-button>
        <el-button
          v-if="canRead && capabilities.linksCreate && !needsConnection"
          type="primary"
          :disabled="saving || deleting || disconnecting"
          @click="openEditor()"
        >Create link</el-button>
      </template>
    </PageHeader>

    <BackendErrorDetails v-if="accessError" :error="accessError" />
    <AccessDenied
      v-else-if="!accessPending && !canRead"
      description="You need BiszPortal.Links.read."
    />
    <div v-else-if="canRead" class="links-content" v-loading="pending">
      <BackendErrorDetails v-if="requestError" :error="requestError" />
      <el-alert v-if="needsConnection" title="Sign in to bisz.me manager to manage links" type="info" :closable="false">
        <el-button tag="a" href="/api/auth/callback/shortlinks" type="primary">Sign in to bisz.me manager</el-button>
      </el-alert>
      <template v-else-if="error">
        <BackendErrorDetails :error="error" />
        <el-button :loading="pending" @click="refresh()">Retry</el-button>
      </template>
      <el-table
        v-else
        :data="links"
        row-key="id"
        :empty-text="pending ? 'Loading links…' : 'No links on this page'"
      >
        <el-table-column label="Short link" min-width="185">
          <template #default="{ row }">
            <div class="shortlink-cell">
              <a :href="shortUrl(row.code)" target="_blank" rel="noopener noreferrer">{{ row.code }}</a>
              <CopyButton :value="shortUrl(row.code)" success-message="Short link copied" />
            </div>
          </template>
        </el-table-column>
        <el-table-column prop="url" label="Destination" min-width="240" show-overflow-tooltip />
        <el-table-column label="Enabled" width="92">
          <template #default="{ row }">{{ row.enabled ? "Yes" : "No" }}</template>
        </el-table-column>
        <el-table-column prop="click_count" label="Clicks" width="80" />
        <el-table-column label="Owner ID" width="106">
          <template #default="{ row }">{{ row.owner_user_id ?? "—" }}</template>
        </el-table-column>
        <el-table-column label="Expires" min-width="170">
          <template #default="{ row }">{{ formatDateTime(row.expires_at) || "—" }}</template>
        </el-table-column>
        <el-table-column
          v-if="capabilities.linksUpdate || capabilities.linksDelete"
          label="Actions"
          width="136"
        >
          <template #default="{ row }">
            <el-button
              v-if="capabilities.linksUpdate"
              link
              type="primary"
              :disabled="pending || saving || deleting || disconnecting"
              @click="openEditor(row as Shortlink)"
            >Edit</el-button>
            <el-button
              v-if="capabilities.linksDelete"
              link
              type="danger"
              :disabled="pending || saving || deleting || disconnecting"
              @click="deleteLink(row as Shortlink)"
            >Delete</el-button>
          </template>
        </el-table-column>
      </el-table>
      <div v-if="page > 0 || hasNextPage" class="links-pagination">
        <el-button :disabled="page === 0 || pending || deleting" @click="page--">Previous</el-button>
        <span>Page {{ page + 1 }}</span>
        <el-button :disabled="!hasNextPage || pending || deleting" @click="page++">Next</el-button>
      </div>
    </div>

    <el-dialog
      v-model="editorOpen"
      :title="editing ? `Edit ${editing.code}` : 'Create link'"
      width="min(480px, calc(100vw - 32px))"
      :show-close="!saving"
      :close-on-click-modal="false"
      :close-on-press-escape="!saving"
    >
      <el-form label-position="top" :disabled="saving" @submit.prevent="saveLink">
        <el-form-item v-if="!editing" label="Custom code">
          <el-input v-model="form.code" maxlength="64" placeholder="Leave blank to generate a code" />
        </el-form-item>
        <el-form-item label="Destination URL" required>
          <el-input v-model="form.url" type="url" maxlength="2048" placeholder="https://example.com" />
        </el-form-item>
        <el-form-item label="Owner ID">
          <el-input v-model="form.ownerId" inputmode="numeric" />
        </el-form-item>
        <el-form-item label="Expires (local time)">
          <el-date-picker
            v-model="form.expiry"
            type="datetime"
            :value-on-clear="null"
            placeholder="No expiry"
          />
        </el-form-item>
        <el-form-item label="Enabled">
          <el-switch v-model="form.enabled" />
        </el-form-item>
        <el-alert v-if="formError" type="error" :title="formError" :closable="false" />
        <div class="links-pagination">
          <el-button :disabled="saving" @click="editorOpen = false">Cancel</el-button>
          <el-button type="primary" native-type="submit" :loading="saving">
            {{ editing ? "Save changes" : "Create link" }}
          </el-button>
        </div>
      </el-form>
    </el-dialog>
  </section>
</template>

<style scoped>
.links-content {
  display: grid;
  min-width: 0;
  gap: 12px;
}

.shortlink-cell {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.shortlink-cell a {
  overflow-wrap: anywhere;
}

.links-pagination {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 12px;
  margin-top: 12px;
}

.links-pagination .el-button {
  margin: 0;
}
</style>
