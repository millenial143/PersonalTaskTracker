package dev.pts.mobile

import androidx.room.*
import kotlinx.coroutines.flow.Flow

@Entity(tableName = "projects")
data class ProjectRow(@PrimaryKey val id: String, val name: String, val description: String, val parentId: String? = null)

@Entity(tableName = "recordings")
data class RecordingRow(
    @PrimaryKey val id: String,
    val kind: String,
    val projectId: String?,
    val projectName: String,
    val createdAt: String,
    val endpoint: String,
    val serverId: String,
    val databaseId: String,
    val status: String = "paused",
    val pcmBytes: Long = 0,
    val audioSha: String? = null,
    val audioBytes: Long = 0,
    val serverAck: Boolean = false,
    val serverState: String? = null,
    val taskId: String? = null,
    val transcript: String? = null,
    val resultText: String? = null,
    val error: String? = null,
    val errorCode: String? = null,
    val localAudioDeleted: Boolean = false,
    val retryRequestId: String? = null
)

@Dao
interface TrackerDao {
    @Query("SELECT * FROM projects ORDER BY name COLLATE NOCASE") fun projects(): List<ProjectRow>
    @Query("SELECT * FROM projects ORDER BY name COLLATE NOCASE") fun observeProjects(): Flow<List<ProjectRow>>
    @Query("DELETE FROM projects") fun clearProjects()
    @Insert(onConflict = OnConflictStrategy.REPLACE) fun putProjects(rows: List<ProjectRow>)
    @Query("SELECT * FROM recordings ORDER BY createdAt DESC") fun recordings(): List<RecordingRow>
    @Query("SELECT * FROM recordings ORDER BY createdAt DESC") fun observeRecordings(): Flow<List<RecordingRow>>
    @Query("SELECT * FROM recordings WHERE id = :id") fun recording(id: String): RecordingRow?
    @Insert(onConflict = OnConflictStrategy.ABORT) fun insert(row: RecordingRow)
    @Update fun update(row: RecordingRow)
    @Query("DELETE FROM recordings WHERE id = :id") fun delete(id: String)
}

@Database(entities = [ProjectRow::class, RecordingRow::class], version = 1, exportSchema = false)
abstract class TrackerDatabase : RoomDatabase() { abstract fun dao(): TrackerDao }
