package dev.pts.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.net.URI
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

class MainActivity : ComponentActivity() {
    private val startTab = mutableIntStateOf(0)
    private val navigationEvent = mutableIntStateOf(0)
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEBUG) startTab.intValue = intent.getIntExtra("start_tab", 0).coerceIn(0, 2)
        setContent { TrackerScreen(this, startTab.intValue, navigationEvent.intValue) }
    }
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (BuildConfig.DEBUG && intent.hasExtra("start_tab")) {
            startTab.intValue = intent.getIntExtra("start_tab", startTab.intValue).coerceIn(0, 2)
            navigationEvent.intValue++
        }
    }
}

private val Palette = lightColorScheme(primary = Color(0xFF536B50), secondary = Color(0xFF716650), background = Color(0xFFF7F8F3), surface = Color.White, surfaceVariant = Color(0xFFE9EEE4))

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TrackerScreen(activity: ComponentActivity, initialTab: Int = 0, navigationEvent: Int = 0) {
    val repo = remember { activity.repository() }
    val ready by repo.ready.collectAsState()
    val projects by repo.dao.observeProjects().collectAsState(initial = emptyList())
    val recordings by repo.dao.observeRecordings().collectAsState(initial = emptyList())
    val connection by repo.connected.collectAsState()
    val message by repo.message.collectAsState()
    val scope = rememberCoroutineScope()
    var tab by remember { mutableIntStateOf(initialTab) }
    val listState = rememberLazyListState()
    LaunchedEffect(initialTab, navigationEvent) { tab = initialTab }
    LaunchedEffect(tab) { listState.scrollToItem(0) }
    var selectedProject by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var pendingRecord by remember { mutableStateOf<(() -> Unit)?>(null) }
    var deleteDraft by remember { mutableStateOf<RecordingRow?>(null) }
    var retarget by remember { mutableStateOf<RecordingRow?>(null) }
    fun action(block: () -> Unit) {
        scope.launch {
            busy = true
            try { withContext(Dispatchers.IO) { block() } } catch (error: Exception) { repo.message.value = Repository.safeMessage(error) }
            finally { busy = false }
        }
    }
    fun startService(id: String) {
        try { activity.startForegroundService(Intent(activity, RecordingService::class.java).setAction(RecordingService.START).putExtra("id", id)) }
        catch (error: Exception) { repo.message.value = Repository.safeMessage(error) }
    }
    fun start(kind: String, project: String?, resumeId: String? = null) {
        scope.launch {
            busy = true
            try {
                val id = resumeId ?: withContext(Dispatchers.IO) { repo.createDraft(kind, project).id }
                startService(id)
            } catch (error: Exception) { repo.message.value = Repository.safeMessage(error) }
            finally { busy = false }
        }
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) pendingRecord?.invoke()
        else repo.message.value = "Для записи нужен доступ к микрофону. Черновики сохранены; разрешение можно включить в настройках Android."
        pendingRecord = null
    }
    fun withMicrophone(block: () -> Unit) {
        if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) block()
        else {
            pendingRecord = block
            permission.launch(if (Build.VERSION.SDK_INT >= 33) arrayOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS) else arrayOf(Manifest.permission.RECORD_AUDIO))
        }
    }

    MaterialTheme(colorScheme = Palette) {
        Scaffold(containerColor = Palette.background, topBar = {
            Column(Modifier.fillMaxWidth().statusBarsPadding().padding(horizontal = 24.dp, vertical = 16.dp)) {
                Text("Personal Tracking System", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
                Text("Идеи под рукой", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }, bottomBar = {
            NavigationBar(containerColor = Color.White) {
                listOf("Задачи" to "✓", "Дневник" to "✎", "Настройки" to "⚙").forEachIndexed { index, (label, symbol) ->
                    NavigationBarItem(selected = tab == index, onClick = { tab = index }, icon = { Text(symbol, fontSize = 23.sp) }, label = { Text(label) }, modifier = Modifier.testTag("tab-$index"))
                }
            }
        }) { padding ->
            if (!ready) Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            else LazyColumn(Modifier.fillMaxSize().padding(padding).testTag("main-list"), state = listState, contentPadding = PaddingValues(horizontal = 20.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                if (message != null) item {
                    Card(colors = CardDefaults.cardColors(containerColor = Palette.surfaceVariant)) {
                        Column(Modifier.padding(14.dp)) { Text(message.orEmpty(), style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("message")); TextButton(onClick = { repo.message.value = null }) { Text("Понятно") } }
                    }
                }
                if (tab == 2) item { SettingsPanel(activity, repo, connection, busy, ::action) }
                else {
                    item {
                        Text(if (tab == 0) "Голосовые задачи" else "Мой дневник", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.SemiBold)
                        Spacer(Modifier.height(6.dp))
                        Text(if (tab == 0) "Выберите проект и расскажите, что нужно сделать." else "Сохраните мысли голосом. Тексты появятся в вашей папке дневника.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    if (connection == null) item {
                        Card { Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) { Text("Подключите свой сервер", style = MaterialTheme.typography.titleMedium); Text("Адрес и ключ устройства нужны для отправки записей."); Button(onClick = { tab = 2 }) { Text("Настроить подключение") } } }
                    }
                    if (tab == 0 && connection != null) item {
                        Card { Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                Text("Проект", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                                TextButton(onClick = { action { repo.refreshProjects() } }, enabled = !busy, modifier = Modifier.testTag("refresh-projects")) { Text("Обновить") }
                            }
                            if (projects.isEmpty()) Text("Сначала синхронизируйте проекты с компьютера, затем обновите список.", style = MaterialTheme.typography.bodyMedium)
                            projects.forEach { project ->
                                val chosen = selectedProject == project.id
                                Row(Modifier.fillMaxWidth().background(if (chosen) Palette.surfaceVariant else Color.Transparent, RoundedCornerShape(12.dp)).clickable { selectedProject = project.id }.padding(10.dp).testTag("project-${project.id}"), verticalAlignment = Alignment.CenterVertically) {
                                    RadioButton(selected = chosen, onClick = { selectedProject = project.id })
                                    Column { Text(project.name, fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Normal); project.parentId?.let { parent -> projects.find { it.id == parent }?.let { Text(it.name, style = MaterialTheme.typography.labelSmall) } } }
                                }
                            }
                        } }
                    }
                    item {
                        Button(onClick = { withMicrophone { start(if (tab == 0) "task" else "diary", if (tab == 0) selectedProject else null) } },
                            enabled = connection != null && !busy && recordings.none { it.status == "recording" } && (tab == 1 || selectedProject != null),
                            modifier = Modifier.fillMaxWidth().height(78.dp).testTag("start-recording"), shape = RoundedCornerShape(22.dp)) {
                            Text(if (tab == 0) "●  Надиктовать задачу" else "●  Сделать запись", style = MaterialTheme.typography.titleMedium)
                        }
                    }
                    item { Text("Мои записи", style = MaterialTheme.typography.titleMedium) }
                    val filtered = recordings.filter { it.kind == if (tab == 0) "task" else "diary" }
                    if (filtered.isEmpty()) item { Text("Здесь появятся черновики и отправленные записи. Можно поставить запись на паузу и вернуться позже.", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(vertical = 14.dp)) }
                    items(filtered, key = { it.id }) { row ->
                        RecordingCard(row, busy, resume = { withMicrophone { start(row.kind, row.projectId, row.id) } }, pause = { activity.startService(Intent(activity, RecordingService::class.java).setAction(RecordingService.PAUSE)) }, finish = { action { repo.finish(row.id) } }, retry = { action { repo.retry(row.id) } }, delete = { deleteDraft = row }, reselect = { retarget = row })
                    }
                }
                item { Spacer(Modifier.height(12.dp)) }
            }
        }
        deleteDraft?.let { row -> AlertDialog(onDismissRequest = { deleteDraft = null }, title = { Text("Удалить черновик?") }, text = { Text("Эта запись ещё не отправлена. Восстановить её после удаления не получится.") }, confirmButton = { TextButton(onClick = { deleteDraft = null; action { repo.discardDraft(row.id) } }) { Text("Удалить") } }, dismissButton = { TextButton(onClick = { deleteDraft = null }) { Text("Отмена") } }) }
        retarget?.let { row -> AlertDialog(onDismissRequest = { retarget = null }, title = { Text("Выберите другой проект") }, text = { Column { projects.forEach { project -> TextButton(onClick = { retarget = null; action { repo.reselectProject(row.id, project.id) } }) { Text(project.name) } } } }, confirmButton = {}, dismissButton = { TextButton(onClick = { retarget = null }) { Text("Отмена") } }) }
    }
}

@Composable
private fun RecordingCard(row: RecordingRow, busy: Boolean, resume: () -> Unit, pause: () -> Unit, finish: () -> Unit, retry: () -> Unit, delete: () -> Unit, reselect: () -> Unit) {
    val state = when (row.status) { "recording" -> "Идёт запись"; "paused" -> "На паузе"; "encoding" -> "Подготовка MP3"; "queued" -> "Ожидает отправки"; "uploading" -> "Отправка"; "processing" -> "Отправлено · обработка"; "ready" -> "Готово"; else -> "Нужно внимание" }
    Card(Modifier.fillMaxWidth().testTag("recording-${row.id}"), colors = CardDefaults.cardColors(containerColor = if (row.status == "recording") Color(0xFFFFEFEA) else Color.White)) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(Modifier.fillMaxWidth()) { Text(state, style = MaterialTheme.typography.labelLarge, color = Palette.primary, modifier = Modifier.weight(1f)); val seconds = row.pcmBytes / 32000; Text("${seconds / 60}:${(seconds % 60).toString().padStart(2, '0')}", style = MaterialTheme.typography.labelLarge) }
            Text(row.resultText?.take(160)?.takeIf { row.kind == "task" } ?: if (row.kind == "task") row.projectName else "Дневниковая запись", style = MaterialTheme.typography.titleMedium)
            Text(runCatching { DateTimeFormatter.ofPattern("d MMM · HH:mm").withZone(ZoneId.systemDefault()).format(Instant.parse(row.createdAt)) }.getOrDefault(row.createdAt), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (row.error != null) Text(row.error, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
            if (row.localAudioDeleted) Text("Аудио на сервере · локальная копия удалена", style = MaterialTheme.typography.labelSmall)
            when (row.status) {
                "recording" -> Button(onClick = pause, modifier = Modifier.testTag("pause-${row.id}")) { Text("Пауза") }
                "paused" -> {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = resume, enabled = !busy && row.pcmBytes < RecordingPolicy.MAX_PCM_BYTES, contentPadding = PaddingValues(horizontal = 8.dp), modifier = Modifier.weight(1f).testTag("resume-${row.id}")) { Text("Продолжить") }
                        OutlinedButton(onClick = finish, enabled = !busy && row.pcmBytes >= 8000, contentPadding = PaddingValues(horizontal = 8.dp), modifier = Modifier.weight(1f).testTag("finish-${row.id}")) { Text("Завершить") }
                    }
                    TextButton(onClick = delete, enabled = !busy) { Text("Удалить черновик") }
                }
                "failed" -> {
                    if (!row.serverAck && row.errorCode == "PROJECT_UNAVAILABLE") TextButton(onClick = reselect, enabled = !busy) { Text("Выбрать другой проект") }
                    else OutlinedButton(onClick = retry, enabled = !busy, modifier = Modifier.testTag("retry-${row.id}")) { Text("Повторить") }
                }
            }
        }
    }
}

@Composable
private fun SettingsPanel(activity: ComponentActivity, repo: Repository, connection: ConnectionSettings?, busy: Boolean, action: (() -> Unit) -> Unit) {
    var address by remember { mutableStateOf("") }
    var port by remember { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var ca by remember { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    LaunchedEffect(connection?.endpoint) {
        connection?.let { val uri = URI(it.endpoint); address = "${uri.scheme}://${uri.host}"; port = if (uri.port > 0) uri.port.toString() else ""; ca = it.caPem }
    }
    val certificatePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) scope.launch {
            try { ca = withContext(Dispatchers.IO) { activity.contentResolver.openInputStream(uri)?.use { input -> val output = java.io.ByteArrayOutputStream(); val buffer = ByteArray(4096); while (true) { val count = input.read(buffer); if (count < 0) break; require(output.size() + count <= 65536) { "Сертификат слишком большой" }; output.write(buffer, 0, count) }; output.toString("UTF-8") } ?: throw IllegalArgumentException("Не удалось прочитать сертификат") } }
            catch (error: Exception) { repo.message.value = Repository.safeMessage(error) }
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(14.dp), modifier = Modifier.fillMaxWidth()) {
        Text("Подключение", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.SemiBold)
        Text("Ваш сервер хранит записи и синхронизирует их с компьютером.", color = MaterialTheme.colorScheme.onSurfaceVariant)
        OutlinedTextField(address, { address = it }, label = { Text("Адрес сервера") }, placeholder = { Text("https://my-server.example") }, singleLine = true, modifier = Modifier.fillMaxWidth().testTag("server-address"))
        OutlinedTextField(port, { port = it.filter(Char::isDigit).take(5) }, label = { Text("Порт") }, placeholder = { Text("443") }, singleLine = true, modifier = Modifier.fillMaxWidth().testTag("server-port"))
        OutlinedTextField(token, { token = it.take(4096) }, label = { Text("Ключ устройства") }, placeholder = { Text(if (connection != null) "Сохранён; введите новый для замены" else "Ключ роли mobile") }, visualTransformation = PasswordVisualTransformation(), singleLine = true, modifier = Modifier.fillMaxWidth().testTag("server-token"))
        Row(verticalAlignment = Alignment.CenterVertically) { Text(if (ca.isBlank()) "Системные сертификаты" else "Добавлен доверенный CA", modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodySmall); TextButton(onClick = { certificatePicker.launch(arrayOf("*/*")) }) { Text("Выбрать CA") } }
        if (ca.isNotBlank()) TextButton(onClick = { ca = "" }) { Text("Убрать дополнительный CA") }
        Button(onClick = { val typedToken = token; val typedAddress = address; val typedPort = port; val typedCa = ca; action { repo.connect(typedAddress, typedPort, typedToken, typedCa) }; token = "" }, enabled = !busy, modifier = Modifier.fillMaxWidth().testTag("connect")) { Text(if (busy) "Проверяем…" else "Сохранить и проверить") }
        if (connection != null) Text("Подключено к ${connection.endpoint}", style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("connected"))
        HorizontalDivider(Modifier.padding(vertical = 8.dp))
        Text("Место на устройстве", style = MaterialTheme.typography.titleLarge)
        Text("Можно удалить локальное аудио, которое сервер уже надёжно сохранил. Черновики и неотправленные записи останутся.", style = MaterialTheme.typography.bodyMedium)
        OutlinedButton(onClick = { action { repo.clearSent() } }, enabled = !busy, modifier = Modifier.fillMaxWidth().testTag("clear-sent")) { Text("Удалить отправленные записи") }
        Text("Personal Tracking System · ${BuildConfig.VERSION_NAME}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}
