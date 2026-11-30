package qa60;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * QA #60 生产实机验证用的「真实 jar」：一个可运行的 Spark 应用主类。
 *
 * 目的：验证「本地上传 → R2 → 预签名下载链接 → Livy/spark-submit 自拉 → 作业跑到 success」
 * 这条链路，所以主类必须能被 Spark 当作应用主类真正执行完并正常退出。
 *
 * 实现要点：Spark 的 Java API 用反射调用（不编译期依赖 spark-core），
 * 这样同一个 jar 在任何 Spark/Scala 版本上都能跑：
 * 集群 classpath 上有 spark-core 时走真正的分布式计算（打印 SPARK_VERSION / SPARK_SUM），
 * 没有时回退到本地求和（打印 PLAIN_SUM），两条路径都以 QA60_PROBE_OK 正常退出。
 */
public final class SparkProbe {

  public static void main(String[] args) {
    System.out.println("QA60_PROBE_START");
    System.out.println("QA60_JAVA=" + System.getProperty("java.version"));
    System.out.println("QA60_ARGS=" + Arrays.toString(args));
    try {
      runSpark();
    } catch (Throwable t) {
      System.out.println(
          "QA60_SPARK_UNAVAILABLE=" + t.getClass().getName() + ": " + t.getMessage());
      System.out.println("QA60_PLAIN_SUM=" + plainSum(1000));
    }
    System.out.println("QA60_PROBE_OK");
  }

  private static void runSpark() throws Exception {
    Class<?> confCls = Class.forName("org.apache.spark.SparkConf");
    Class<?> ctxCls = Class.forName("org.apache.spark.api.java.JavaSparkContext");
    Object conf = confCls.getConstructor().newInstance();
    Method setAppName = confCls.getMethod("setAppName", String.class);
    setAppName.invoke(conf, "qa60-spark-probe");
    Object ctx = ctxCls.getConstructor(confCls).newInstance(conf);
    try {
      System.out.println("QA60_SPARK_VERSION=" + ctxCls.getMethod("version").invoke(ctx));
      System.out.println("QA60_SPARK_MASTER=" + ctxCls.getMethod("master").invoke(ctx));
      Class<?> rddCls = Class.forName("org.apache.spark.api.java.JavaRDD");
      Method parallelize = ctxCls.getMethod("parallelize", List.class, int.class);
      Object rdd = parallelize.invoke(ctx, Arrays.asList(1, 2, 3, 4, 5, 6, 7, 8), 2);
      Object collected = rddCls.getMethod("collect").invoke(rdd);
      List<Object> values = new ArrayList<Object>();
      for (Object o : (List<?>) collected) {
        values.add(o);
      }
      long sum = 0;
      for (Object o : values) {
        sum += ((Number) o).longValue();
      }
      long count = (Long) rddCls.getMethod("count").invoke(rdd);
      System.out.println("QA60_SPARK_SUM=" + sum + " elements=" + values.size() + " count=" + count);
    } finally {
      ctxCls.getMethod("stop").invoke(ctx);
    }
  }

  private static long plainSum(int n) {
    long s = 0;
    for (int i = 1; i <= n; i++) {
      s += i;
    }
    return s;
  }
}
