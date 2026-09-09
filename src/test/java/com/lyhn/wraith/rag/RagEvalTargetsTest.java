package com.lyhn.wraith.rag;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.*;

/** 保证方法题在当前代码版本可作答。只跑产品分块器，不依赖向量模型或本地索引。 */
class RagEvalTargetsTest {
    private static final Path SOURCE = Path.of("src/main/java/com/lyhn/wraith").toAbsolutePath();
    private static final Path QUESTIONS = Path.of("scripts/rag-eval/extended.jsonl");

    @Test
    void everyQueryNamesOneRealMethodChunk() throws Exception {
        var mapper = new ObjectMapper();
        var chunker = new CodeChunker();
        Map<Path, List<CodeChunk>> cache = new HashMap<>();
        Set<String> questions = new HashSet<>();
        int line = 0;
        for (String row : Files.readAllLines(QUESTIONS)) {
            line++;
            if (row.isBlank()) continue;
            var item = mapper.readTree(row);
            String where = QUESTIONS + ":" + line + " " + row;
            for (String field : List.of("q", "group", "path", "method")) {
                var value = item.path(field);
                assertTrue(value.isTextual() && !value.asText().isBlank(), where);
            }
            assertTrue(questions.add(item.get("q").asText().strip()), "重复查询 " + where);
            Path file = SOURCE.resolve(item.get("path").asText()).normalize();
            assertTrue(file.startsWith(SOURCE) && Files.isRegularFile(file), "无效目标文件 " + where);
            if (!cache.containsKey(file)) cache.put(file, chunker.chunkFile(file));
            String signature = " " + item.get("method").asText();
            long matches = cache.get(file).stream()
                    .filter(c -> "method".equals(c.chunkType()) && c.name().endsWith(signature))
                    .count();
            assertEquals(1, matches, "方法已变更或无法唯一定位 " + where);
        }
        assertFalse(questions.isEmpty(), "方法查询集为空");
    }
}
